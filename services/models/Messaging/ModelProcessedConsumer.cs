using System.Text.Json;
using MassTransit;
using Microsoft.EntityFrameworkCore;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Consumes <c>ModelProcessed</c> (the Processing worker finished): fills the
/// geometry metadata and moves the model Processing → Ready.
///
/// Guarantees (step 6.1, ADR 0023):
/// * idempotent — the <c>eventId</c> marker and the model update commit in ONE
///   transaction, so a redelivered event is a no-op and a crash between them
///   applies neither;
/// * a model deleted while processing is not an error: the event is consumed
///   (marker committed) and the produced artifacts are removed, so the message
///   can never loop;
/// * a stale event (the model is no longer Processing — e.g. after a retry)
///   is consumed and logged, not applied.
/// </summary>
public sealed class ModelProcessedConsumer : IConsumer<ModelProcessed>
{
    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly ILogger<ModelProcessedConsumer> _logger;

    public ModelProcessedConsumer(
        AppDbContext context,
        IFileStorageService fileStorage,
        ILogger<ModelProcessedConsumer> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _logger = logger;
    }

    public async Task Consume(ConsumeContext<ModelProcessed> context)
    {
        var message = context.Message;
        var cancellationToken = context.CancellationToken;

        await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

        var recorded = await ProcessedEventRecorder.TryRecordAsync(_context, message.EventId, cancellationToken);
        if (recorded == 0)
        {
            _logger.LogInformation(
                ">>> [PROCESSED] Event {EventId} was already applied; skipping (model {ModelId})",
                message.EventId, message.ModelId);
            return;
        }

        var model = await _context.Models
            .FirstOrDefaultAsync(m => m.id == message.ModelId, cancellationToken);

        if (model is null)
        {
            // The model was deleted while it was being processed: consume the
            // event (commit the marker) and drop the artifacts nobody will
            // reference. Never fail — a retry would loop forever.
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            await _fileStorage.DeleteObjectAsync(message.GlbKey, cancellationToken);
            await _fileStorage.DeleteObjectAsync(message.PreviewKey, cancellationToken);

            _logger.LogInformation(
                ">>> [PROCESSED] Model {ModelId} no longer exists; event {EventId} consumed and artifacts removed",
                message.ModelId, message.EventId);
            return;
        }

        // Step 6.5c-3a: quiet UV-only re-analysis updates ONLY UV fields and
        // never changes model status, processed GLB, preview or geometry stats.
        if (string.Equals(message.Reprocess, "analysis", StringComparison.OrdinalIgnoreCase))
        {
            if (message.HasUv.HasValue)
            {
                model.has_uv = message.HasUv.Value;
            }
            if (message.UvOutOfRange.HasValue)
            {
                model.uv_out_of_range = message.UvOutOfRange.Value;
            }
            if (message.UvOverlapRatio.HasValue)
            {
                model.uv_overlap_ratio = message.UvOverlapRatio.Value;
            }
            if (message.UvTiled.HasValue)
            {
                model.uv_tiled = message.UvTiled.Value;
            }
            if (message.UvOverlap.HasValue)
            {
                model.uv_overlap = message.UvOverlap.Value;
            }
            if (!string.IsNullOrWhiteSpace(message.UvOverlapLevel))
            {
                model.uv_overlap_level = message.UvOverlapLevel;
            }

            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            _logger.LogInformation(
                ">>> [REANALYZE] Model {ModelId} UV updated quietly (status stays {Status}, tiled={Tiled}, overlap={Overlap}, level={Level})",
                message.ModelId, model.status, model.uv_tiled, model.uv_overlap, model.uv_overlap_level);
            return;
        }

        if (model.status != ModelStatus.Processing)
        {
            // Stale attempt (the user retried, or the model was failed by a
            // deadline): consume the event without touching the model.
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            _logger.LogWarning(
                ">>> [PROCESSED] Model {ModelId} is {Status}, not Processing; event {EventId} ignored",
                message.ModelId, model.status, message.EventId);
            return;
        }

        // Guard (step 6.5c-3a): a non-paint ModelProcessed (no Version) must not
        // overwrite a model's active painted GLB/preview if an Applied texture
        // version already exists with its own artifacts.
        var isPaintRebuild = message.Version.HasValue;
        var hasAppliedPaint = !isPaintRebuild && await _context.ModelTextures
            .AnyAsync(t => t.model_id == message.ModelId && t.status == Entities.TextureStatus.Applied && t.glb_key != null, cancellationToken);
        if (!hasAppliedPaint)
        {
            model.glb_object_key = message.GlbKey;
            model.preview_object_key = message.PreviewKey;
        }
        else
        {
            _logger.LogWarning(
                ">>> [PROCESSED] Model {ModelId} has Applied paint; keeping existing glb/preview keys instead of {GlbKey}",
                message.ModelId, message.GlbKey);
        }
        model.vertex_count = message.VertexCount;
        model.face_count = message.FaceCount;
        model.bounding_box = JsonSerializer.Serialize(message.BoundingBox);
        if (message.HasUv.HasValue)
        {
            model.has_uv = message.HasUv.Value;
        }
        // UV analysis (step 6.5c-3): the UI warns about tiling/overlap instead
        // of pretending the brush is broken.
        if (message.UvOutOfRange.HasValue)
        {
            model.uv_out_of_range = message.UvOutOfRange.Value;
        }
        if (message.UvOverlapRatio.HasValue)
        {
            model.uv_overlap_ratio = message.UvOverlapRatio.Value;
        }
        if (message.UvTiled.HasValue)
        {
            model.uv_tiled = message.UvTiled.Value;
        }
        if (message.UvOverlap.HasValue)
        {
            model.uv_overlap = message.UvOverlap.Value;
        }
        if (!string.IsNullOrWhiteSpace(message.UvOverlapLevel))
        {
            model.uv_overlap_level = message.UvOverlapLevel;
        }
        // Paint rebuild (step 6.5c): the per-version artifacts belong to the
        // texture row, while the model keeps pointing at the CURRENT objects.
        if (message.Version is int version
            && !string.IsNullOrWhiteSpace(message.VersionGlbKey)
            && !string.IsNullOrWhiteSpace(message.VersionPreviewKey))
        {
            // Every material row of the version points at the same rebuilt GLB
            // and preview (they are per version, not per material).
            var rows = await _context.ModelTextures
                .Where(t => t.model_id == message.ModelId && t.version == version)
                .ToListAsync(cancellationToken);
            foreach (var texture in rows)
            {
                texture.glb_key = message.VersionGlbKey;
                texture.preview_key = message.VersionPreviewKey;
                texture.updated_at = DateTime.UtcNow;
            }
        }

        model.MoveTo(ModelStatus.Ready);

        // The marker INSERT and this update share one transaction.
        await _context.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        _logger.LogInformation(
            ">>> [PROCESSED] Model {ModelId} is Ready (vertices {VertexCount}, faces {FaceCount})",
            message.ModelId, message.VertexCount, message.FaceCount);
    }
}
