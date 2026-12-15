using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using ThreePaint.Models.Api;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;

namespace ThreePaint.Models.Services;

/// <summary>
/// The temporary drawing unwrap of a model (step 6.5d-4a, ADR 0027).
///
/// <para>
/// The unwrap is built by Processing (xatlas + bake) and stored as a
/// <see cref="ModelAtlas"/> row: one per (model, algorithm version), immutable
/// once Ready. Every paint version references the SAME atlas — otherwise
/// version N and N+1 would paint different texels of the same surface and
/// rollback/undo/comparison would break (ADR 0027 §3.2).
/// </para>
/// <para>
/// The original upload is never modified: the atlas GLB and the baked PNGs live
/// under their own keys, and «Исходная» keeps the uploaded file.
/// </para>
/// </summary>
public interface IAtlasService
{
    /// <summary>The current algorithm version an atlas is built with.</summary>
    int AlgorithmVersion { get; }

    Task<ServiceResult<AtlasDto>> GetAsync(Guid modelId, string ownerId, CancellationToken ct = default);

    Task<ServiceResult<AtlasDto>> RequestAsync(Guid modelId, string ownerId, CancellationToken ct = default);
}

public sealed class AtlasService : IAtlasService
{
    /// <summary>
    /// Algorithm version of the unwrap/bake (ADR 0027). Bumped when the
    /// algorithm changes: a new version is a new row, never an in-place
    /// rewrite, so atlases already used by paint versions stay valid.
    /// </summary>
    public const int CurrentAlgorithmVersion = 1;

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly AppDbContext _context;
    private readonly IUserLimits _limits;
    private readonly IModelEventPublisher _publisher;
    private readonly ILogger<AtlasService> _logger;

    public AtlasService(
        AppDbContext context,
        IUserLimits limits,
        IModelEventPublisher publisher,
        ILogger<AtlasService> logger)
    {
        _context = context;
        _limits = limits;
        _publisher = publisher;
        _logger = logger;
    }

    public int AlgorithmVersion => CurrentAlgorithmVersion;

    public async Task<ServiceResult<AtlasDto>> GetAsync(
        Guid modelId, string ownerId, CancellationToken ct = default)
    {
        var model = await _context.Models
            .FirstOrDefaultAsync(m => m.id == modelId && m.owner_id == ownerId, ct);
        if (model is null)
        {
            // IDOR rule (ADR 0021 §6): a foreign or unknown model is a 404.
            return ServiceResult<AtlasDto>.NotFound("Model not found.");
        }

        var atlas = await _context.ModelAtlases
            .FirstOrDefaultAsync(a => a.model_id == modelId && a.atlas_version == CurrentAlgorithmVersion, ct);
        if (atlas is null)
        {
            return ServiceResult<AtlasDto>.NotFound("Временная развёртка для этой модели ещё не построена.");
        }

        return ServiceResult<AtlasDto>.Ok(ToDto(atlas));
    }

    public async Task<ServiceResult<AtlasDto>> RequestAsync(
        Guid modelId, string ownerId, CancellationToken ct = default)
    {
        var model = await _context.Models
            .FirstOrDefaultAsync(m => m.id == modelId && m.owner_id == ownerId, ct);
        if (model is null)
        {
            return ServiceResult<AtlasDto>.NotFound("Model not found.");
        }

        if (model.status != Domain.ModelStatus.Ready)
        {
            return ServiceResult<AtlasDto>.Conflict(
                "model_not_ready",
                "Подготовка к рисованию доступна только для обработанной модели.");
        }

        if (model.has_uv != true)
        {
            // Without the ORIGINAL UVs there is nothing to bake the colours
            // from: the unwrap replaces the UVs, it does not create textures.
            return ServiceResult<AtlasDto>.Conflict(
                "atlas_requires_uv",
                "У модели нет UV-развёртки: запекать исходные цвета не из чего.");
        }

        if (model.face_count is int faces && faces > _limits.MaxAtlasTriangles)
        {
            return ServiceResult<AtlasDto>.Conflict(
                "atlas_too_large",
                $"Модель слишком подробная для временной развёртки (больше {_limits.MaxAtlasTriangles} треугольников).");
        }

        var atlas = await _context.ModelAtlases
            .FirstOrDefaultAsync(a => a.model_id == modelId && a.atlas_version == CurrentAlgorithmVersion, ct);

        if (atlas is { status: AtlasStatus.Ready })
        {
            // Idempotent: asking again for a built unwrap returns it.
            return ServiceResult<AtlasDto>.Ok(ToDto(atlas));
        }

        if (atlas is { status: AtlasStatus.Pending })
        {
            // Already in flight: return it (the SPA keeps polling).
            return ServiceResult<AtlasDto>.Ok(ToDto(atlas));
        }

        if (atlas is null)
        {
            atlas = new ModelAtlas
            {
                id = Guid.NewGuid(),
                model_id = model.id,
                atlas_version = CurrentAlgorithmVersion,
                status = AtlasStatus.Pending,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            };
            _context.ModelAtlases.Add(atlas);
        }
        else
        {
            // A failed attempt: retry with the same algorithm version.
            atlas.status = AtlasStatus.Pending;
            atlas.failure_code = null;
            atlas.failure_reason = null;
            atlas.updated_at = DateTime.UtcNow;
        }

        // Outbox (ADR 0023): the row and the event commit together, so a crash
        // can never leave a Pending atlas nobody will ever build.
        await _publisher.PublishAtlasRequestedAsync(
            model, atlas, _limits.MaxAtlasSize, _limits.MaxAtlasTriangles, ct);
        await _context.SaveChangesAsync(ct);

        _logger.LogInformation(
            ">>> [ATLAS] Requested unwrap v{Version} for model {ModelId} ({Triangles} triangles, atlas up to {MaxSize} px)",
            atlas.atlas_version, model.id, model.face_count, _limits.MaxAtlasSize);

        return ServiceResult<AtlasDto>.Ok(ToDto(atlas));
    }

    private static AtlasDto ToDto(ModelAtlas atlas)
    {
        var targets = string.IsNullOrWhiteSpace(atlas.targets)
            ? Array.Empty<AtlasTargetDto>()
            : JsonSerializer.Deserialize<List<AtlasTextureTarget>>(atlas.targets, Json)
                ?.Select(t => new AtlasTargetDto(t.materialIndex, t.width, t.height, t.sizeBytes))
                .ToArray()
              ?? Array.Empty<AtlasTargetDto>();

        AtlasMetricsDto? metrics = null;
        if (!string.IsNullOrWhiteSpace(atlas.metrics))
        {
            var parsed = JsonSerializer.Deserialize<AtlasMetricsData>(atlas.metrics, Json);
            if (parsed is not null)
            {
                metrics = new AtlasMetricsDto(
                    parsed.chartCount, parsed.fillRatio, parsed.triangleCount, parsed.bakeMs, parsed.totalMs);
            }
        }

        return new AtlasDto(
            atlas.id,
            atlas.atlas_version,
            atlas.status.ToString(),
            atlas.created_at,
            atlas.updated_at,
            targets,
            metrics,
            atlas.failure_code,
            atlas.failure_reason);
    }
}
