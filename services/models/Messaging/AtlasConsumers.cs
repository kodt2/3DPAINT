using System.Text.Json;
using MassTransit;
using Microsoft.EntityFrameworkCore;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Consumes <c>AtlasReady</c> (the temporary drawing unwrap is stored) and moves
/// the <see cref="ModelAtlas"/> row Pending → Ready (step 6.5d-4a, ADR 0027).
///
/// <para>
/// Same guarantees as <see cref="ModelProcessedConsumer"/>: the idempotency
/// marker and the row are committed in ONE transaction, a model deleted while
/// the unwrap was being built consumes the event and removes the artifacts
/// (never loops), and a stale event (the row is already Ready or the algorithm
/// version moved on) is consumed and logged.
/// </para>
/// </summary>
public sealed class AtlasReadyConsumer : IConsumer<AtlasReady>
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly ILogger<AtlasReadyConsumer> _logger;

    public AtlasReadyConsumer(
        AppDbContext context,
        IFileStorageService fileStorage,
        ILogger<AtlasReadyConsumer> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _logger = logger;
    }

    public Task Consume(ConsumeContext<AtlasReady> context) =>
        HandleAsync(context.Message, context.CancellationToken);

    /// <summary>
    /// The effect of the event, callable without a bus (the integration tests
    /// drive it directly). <see cref="Consume"/> is a one-line delegation, so
    /// production and tests run exactly the same code.
    /// </summary>
    public async Task HandleAsync(AtlasReady message, CancellationToken ct)
    {

        await using var transaction = await _context.Database.BeginTransactionAsync(ct);

        if (await ProcessedEventRecorder.TryRecordAsync(_context, message.EventId, ct) == 0)
        {
            _logger.LogInformation(
                ">>> [ATLAS] Event {EventId} was already applied; skipping (model {ModelId})",
                message.EventId, message.ModelId);
            return;
        }

        var atlas = await _context.ModelAtlases.FirstOrDefaultAsync(
            a => a.model_id == message.ModelId && a.atlas_version == message.AtlasVersion, ct);

        if (atlas is null)
        {
            // The model (and its atlas rows) were deleted while the unwrap was
            // building: consume the event and drop the artifacts nobody owns.
            await _context.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
            await DeleteArtifactsAsync(message.GlbKey, message.Targets.Select(t => t.TextureKey), ct);
            _logger.LogInformation(
                ">>> [ATLAS] Model {ModelId} no longer exists; event {EventId} consumed and artifacts removed",
                message.ModelId, message.EventId);
            return;
        }

        if (atlas.status == AtlasStatus.Ready)
        {
            // Redelivery after the row was already applied: consume, no-op.
            await _context.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
            return;
        }

        atlas.status = AtlasStatus.Ready;
        atlas.glb_key = message.GlbKey;
        atlas.targets = JsonSerializer.Serialize(
            message.Targets
                .OrderBy(t => t.MaterialIndex)
                .Select(t => new AtlasTextureTarget(
                    t.MaterialIndex, t.TextureKey, t.Width, t.Height, t.SizeBytes))
                .ToList(),
            Json);
        atlas.metrics = JsonSerializer.Serialize(
            new AtlasMetricsData(
                message.Metrics.ChartCount,
                message.Metrics.FillRatio,
                message.Metrics.TriangleCount,
                message.Metrics.BakeMs,
                message.Metrics.TotalMs),
            Json);
        atlas.failure_code = null;
        atlas.failure_reason = null;
        atlas.updated_at = DateTime.UtcNow;

        await _context.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);

        _logger.LogInformation(
            ">>> [ATLAS] Model {ModelId}: unwrap v{Version} ready ({Materials} material(s), {Charts} charts, {Fill:P0} fill)",
            message.ModelId, message.AtlasVersion, message.Targets.Count,
            message.Metrics.ChartCount, message.Metrics.FillRatio);
    }

    private async Task DeleteArtifactsAsync(
        string glbKey, IEnumerable<string> textureKeys, CancellationToken ct)
    {
        await _fileStorage.DeleteObjectAsync(glbKey, ct);
        foreach (var key in textureKeys)
        {
            await _fileStorage.DeleteObjectAsync(key, ct);
        }
    }
}

/// <summary>
/// Consumes <c>AtlasFailed</c>: the unwrap could not be built, so the row goes
/// Pending → Failed with the stable code the SPA explains (ADR 0027).
/// </summary>
public sealed class AtlasFailedConsumer : IConsumer<AtlasFailed>
{
    private readonly AppDbContext _context;
    private readonly ILogger<AtlasFailedConsumer> _logger;

    public AtlasFailedConsumer(AppDbContext context, ILogger<AtlasFailedConsumer> logger)
    {
        _context = context;
        _logger = logger;
    }

    public Task Consume(ConsumeContext<AtlasFailed> context) =>
        HandleAsync(context.Message, context.CancellationToken);

    /// <summary>The effect of the event, callable without a bus (see AtlasReadyConsumer).</summary>
    public async Task HandleAsync(AtlasFailed message, CancellationToken ct)
    {

        await using var transaction = await _context.Database.BeginTransactionAsync(ct);

        if (await ProcessedEventRecorder.TryRecordAsync(_context, message.EventId, ct) == 0)
        {
            return;
        }

        var atlas = await _context.ModelAtlases.FirstOrDefaultAsync(
            a => a.model_id == message.ModelId && a.atlas_version == message.AtlasVersion, ct);

        if (atlas is null || atlas.status == AtlasStatus.Ready)
        {
            // Deleted or already built: consume, never loop.
            await _context.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
            return;
        }

        atlas.status = AtlasStatus.Failed;
        atlas.failure_code = message.Code;
        atlas.failure_reason = message.Reason;
        atlas.updated_at = DateTime.UtcNow;

        await _context.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);

        _logger.LogInformation(
            ">>> [ATLAS] Model {ModelId}: unwrap v{Version} failed with {Code}",
            message.ModelId, message.AtlasVersion, message.Code);
    }
}
