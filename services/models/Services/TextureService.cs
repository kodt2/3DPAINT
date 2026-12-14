using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using ThreePaint.Models.Api;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Options;

namespace ThreePaint.Models.Services;

/// <summary>
/// Paint slice 1 storage side (step 6.5a, ADR 0010 §10): create a Pending
/// version with a presigned PUT, verify the uploaded PNG, make it the current
/// paint of the model, roll back the previous one and hand the rebuild to
/// Processing.
///
/// The upload itself never goes through the service (presigned, ADR 0021); this
/// class owns the parts the browser cannot be trusted with: the key layout, the
/// limits, the PNG header check, the version arbitration (baseVersion) and the
/// atomic state change.
/// </summary>
public interface ITextureService
{
    Task<ServiceResult<IReadOnlyList<TextureDto>>> ListAsync(Guid modelId, string ownerId, CancellationToken ct = default);
    Task<ServiceResult<CreateTextureResponse>> CreateAsync(Guid modelId, string ownerId, CreateTextureRequest request, CancellationToken ct = default);
    Task<ServiceResult<CompleteTextureResponse>> CompleteAsync(Guid modelId, string ownerId, int version, CancellationToken ct = default);
    /// <summary>
    /// Roll a saved version forward (ADR 0010 §10: versions are immutable, so a
    /// rollback is a NEW version that reuses an old object and records
    /// <c>restored_from_version</c>). No upload happens: the object already
    /// exists, and the rebuild is queued exactly like a normal save.
    /// </summary>
    Task<ServiceResult<CompleteTextureResponse>> RestoreAsync(
        Guid modelId, string ownerId, int version, CancellationToken ct = default);

    Task<ServiceResult<string>> GetDownloadUrlAsync(Guid modelId, string ownerId, int version, CancellationToken ct = default);
}

/// <summary>
/// Outcome of a texture operation: either a value or a ProblemDetails-shaped
/// error (status + code + detail). Keeps the controller free of business rules
/// and makes every refusal testable without HTTP.
/// </summary>
public sealed record ServiceResult<T>(
    T? Value,
    int? Status,
    string? Code,
    string? Detail,
    IReadOnlyDictionary<string, object?>? Extensions = null)
{
    public bool IsSuccess => Status is null;

    public static ServiceResult<T> Ok(T value) => new(value, null, null, null);
    public static ServiceResult<T> NotFound(string detail) => new(default, 404, null, detail);
    public static ServiceResult<T> Conflict(string code, string detail) => new(default, 409, code, detail);
    public static ServiceResult<T> BadRequest(string code, string detail) => new(default, 400, code, detail);
    public static ServiceResult<T> Unprocessable(string code, string detail) => new(default, 422, code, detail);
    public static ServiceResult<T> TooMany(string detail) => new(default, 429, null, detail);
    public static ServiceResult<T> Forbidden(string code, string detail) => new(default, 403, code, detail);

    /// <summary>Re-types the failure of another result, keeping status/code/detail.</summary>
    public static ServiceResult<T> Failure<TFrom>(ServiceResult<TFrom> other) =>
        new(default, other.Status, other.Code, other.Detail, other.Extensions);
}

public sealed class TextureService : ITextureService
{
    /// <summary>PNG signature (RFC 2083 §3): 89 50 4E 47 0D 0A 1A 0A.</summary>
    private static readonly byte[] PngMagic = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

    /// <summary>Bytes needed for the signature + IHDR (8 + 4 + 4 + 8 + 5).</summary>
    private const int HeaderBytes = 33;

    private readonly AppDbContext _context;
    private readonly IFileStorageService _files;
    private readonly IUserLimits _limits;
    private readonly IModelEventPublisher _publisher;
    private readonly ILogger<TextureService> _logger;
    private readonly PresignedUploadOptions _presigned;

    public TextureService(
        AppDbContext context,
        IFileStorageService files,
        IUserLimits limits,
        IModelEventPublisher publisher,
        IOptions<PresignedUploadOptions> presigned,
        ILogger<TextureService> logger)
    {
        _context = context;
        _files = files;
        _limits = limits;
        _publisher = publisher;
        _presigned = presigned.Value;
        _logger = logger;
    }

    public async Task<ServiceResult<IReadOnlyList<TextureDto>>> ListAsync(
        Guid modelId, string ownerId, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            // Foreign and missing are indistinguishable (IDOR rule, ADR 0021 §6).
            return ServiceResult<IReadOnlyList<TextureDto>>.NotFound("Модель не найдена.");
        }

        var rows = await _context.ModelTextures
            .Where(t => t.model_id == modelId)
            .OrderByDescending(t => t.version)
            .ToListAsync(ct);

        // Only the current version gets a download URL: listing every version
        // would sign a URL per row for no reason (the client asks explicitly).
        var dtos = new List<TextureDto>(rows.Count);
        foreach (var row in rows)
        {
            var url = row.status == TextureStatus.Applied
                ? await _files.GetFileUrlAsync(row.object_key, ct)
                : null;
            dtos.Add(ToDto(row, url));
        }

        return ServiceResult<IReadOnlyList<TextureDto>>.Ok(dtos);
    }

    public async Task<ServiceResult<CreateTextureResponse>> CreateAsync(
        Guid modelId, string ownerId, CreateTextureRequest request, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            // Foreign or missing model: 404, never 403 — an attacker must not
            // learn that the id exists (ADR 0021 §6, IDOR rule).
            return ServiceResult<CreateTextureResponse>.NotFound("Модель не найдена.");
        }

        if (model.status != Domain.ModelStatus.Ready)
        {
            return ServiceResult<CreateTextureResponse>.Conflict(
                "model_not_ready", "Покраска доступна только для обработанной модели.");
        }

        if (model.has_uv != true)
        {
            return ServiceResult<CreateTextureResponse>.Conflict(
                "texture_requires_uv",
                "У модели нет UV-развёртки: рисование по поверхности невозможно.");
        }

        var targets = request.Targets ?? [];
        if (targets.Count == 0)
        {
            return ServiceResult<CreateTextureResponse>.BadRequest(
                "texture_invalid", "Не указан ни один материал для покраски.");
        }

        if (targets.Count > _limits.MaxPaintedMaterials)
        {
            // A version paints a bounded set of materials (ADR 0010 поправка
            // 6.5c-3): each one is a PNG upload and another image in the GLB.
            return ServiceResult<CreateTextureResponse>.Conflict(
                "texture_too_many_materials",
                $"За одно сохранение можно покрасить не больше {_limits.MaxPaintedMaterials} материалов.");
        }

        var indices = new HashSet<int>();
        long totalBytes = 0;
        foreach (var target in targets)
        {
            if (target.MaterialIndex < 0)
            {
                return ServiceResult<CreateTextureResponse>.BadRequest(
                    "texture_invalid", "Индекс материала не может быть отрицательным.");
            }

            if (!indices.Add(target.MaterialIndex))
            {
                return ServiceResult<CreateTextureResponse>.BadRequest(
                    "texture_invalid", $"Материал {target.MaterialIndex} указан дважды.");
            }

            if (target.Width <= 0 || target.Height <= 0)
            {
                return ServiceResult<CreateTextureResponse>.BadRequest(
                    "texture_invalid", "Не указаны размеры текстуры.");
            }

            if (target.Width > _limits.MaxTextureDimension || target.Height > _limits.MaxTextureDimension)
            {
                // Slice 1: 4096 is refused on purpose (ADR 0010 §7) — it needs an
                // explicit user confirmation and a memory warning, slice 2.
                return ServiceResult<CreateTextureResponse>.Conflict(
                    "texture_dimension_exceeded",
                    $"Максимальный размер текстуры — {_limits.MaxTextureDimension}×{_limits.MaxTextureDimension}.");
            }

            // Worst case (an incompressible PNG is 4 bytes/px + header): the
            // budget is checked before any upload starts, so a client cannot
            // reserve an unbounded amount of storage with one save.
            totalBytes += (long)target.Width * target.Height * 4 + 1024;
        }

        if (totalBytes > _limits.MaxPaintVersionBytes)
        {
            return ServiceResult<CreateTextureResponse>.Conflict(
                "texture_too_large",
                $"Суммарный размер текстур версии больше лимита ({_limits.MaxPaintVersionBytes / (1024 * 1024)} МБ).");
        }

        // Current state: the highest version (any status) is what the client
        // must name as baseVersion, otherwise it is painting over something it
        // has never seen (ADR 0010 §10).
        var currentVersion = await _context.ModelTextures
            .Where(t => t.model_id == modelId)
            .Select(t => (int?)t.version)
            .MaxAsync(ct) ?? 0;
        if (request.BaseVersion != currentVersion)
        {
            // The client needs the number to offer "open the current version"
            // (ADR 0010 §10): the conflict carries it as an extension.
            return ServiceResult<CreateTextureResponse>.Conflict(
                "texture_version_conflict",
                $"Модель уже покрашена в версии {currentVersion}. Откройте актуальную версию и повторите сохранение.")
                with { Extensions = new Dictionary<string, object?> { ["currentVersion"] = currentVersion } };
        }

        // Soft quota, exactly like the pending-model quota (ADR 0021 §7): two
        // parallel creates may both pass, the objects are swept if never completed.
        var pending = await _context.ModelTextures
            .CountAsync(t => t.model_id == modelId && t.status == TextureStatus.Pending, ct);
        if (pending + targets.Count > _presigned.PendingQuota)
        {
            return ServiceResult<CreateTextureResponse>.TooMany(
                "Слишком много незавершённых сохранений. Попробуйте ещё раз.");
        }

        var version = currentVersion + 1;
        var rows = new List<ModelTexture>(targets.Count);
        foreach (var target in targets)
        {
            rows.Add(new ModelTexture
            {
                id = Guid.NewGuid(),
                model_id = modelId,
                version = version,
                material_index = target.MaterialIndex,
                kind = "baseColor",
                status = TextureStatus.Pending,
                object_key = ObjectKey(ownerId, modelId, version, target.MaterialIndex),
                width = target.Width,
                height = target.Height,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            });
        }

        _context.ModelTextures.AddRange(rows);
        await _context.SaveChangesAsync(ct);

        var uploads = new List<TextureUploadDto>(rows.Count);
        foreach (var row in rows)
        {
            var upload = await _files.CreatePresignedUploadAsync(row.object_key, "image/png", ct);
            uploads.Add(new TextureUploadDto(row.id, row.material_index, upload.Url, upload.ExpiresAt, upload.Headers));
        }

        _logger.LogInformation(
            ">>> [PAINT] Texture v{Version} of model {ModelId} created (Pending, {Count} material(s))",
            version, modelId, rows.Count);

        return ServiceResult<CreateTextureResponse>.Ok(new CreateTextureResponse(version, uploads));
    }

    public async Task<ServiceResult<CompleteTextureResponse>> CompleteAsync(
        Guid modelId, string ownerId, int version, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Модель не найдена.");
        }

        var rows = await _context.ModelTextures
            .Where(t => t.model_id == modelId && t.version == version)
            .OrderBy(t => t.material_index)
            .ToListAsync(ct);
        if (rows.Count == 0)
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Версия текстуры не найдена.");
        }

        // Idempotent: a repeated complete of the CURRENT version answers with
        // its state instead of creating anything (the client may retry after a
        // network hiccup).
        if (rows.All(r => r.status == TextureStatus.Applied))
        {
            return ServiceResult<CompleteTextureResponse>.Ok(
                new CompleteTextureResponse(version, TextureStatus.Applied.ToString(), model.status.ToString()));
        }

        if (rows.Any(r => r.status != TextureStatus.Pending))
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "texture_invalid", "Эта версия уже не может быть подтверждена.");
        }

        if (model.status != Domain.ModelStatus.Ready)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "model_not_ready", "Модель занята обработкой: дождитесь завершения.");
        }

        // A version applies as a WHOLE (step 6.5c-3): every target is verified
        // before anything is marked Applied, so a half-uploaded save can never
        // become the current paint of the model.
        foreach (var row in rows)
        {
            var verified = await VerifyUploadAsync(row, ct);
            if (!verified.IsSuccess)
            {
                return ServiceResult<CompleteTextureResponse>.Failure(verified);
            }
        }

        // Verification filled size/width/height on the tracked rows; persist it
        // before the status UPDATE below (which is raw SQL and bypasses the
        // change tracker). Without this the published event carried
        // sizeBytes = 0, which the worker's contract rejects — the model then
        // sat in Processing forever (found by the multi-material e2e run).
        await _context.SaveChangesAsync(ct);

        using var transaction = await _context.Database.BeginTransactionAsync(ct);

        // Previous current versions step down (history is append-only, nothing
        // is deleted — ADR 0010 §11).
        await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Superseded', updated_at = now()
WHERE model_id = {modelId} AND status = 'Applied' AND version <> {version}");

        var affected = await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Applied', updated_at = now()
WHERE model_id = {modelId} AND version = {version} AND status = 'Pending'");
        if (affected != rows.Count)
        {
            // Lost the race against a parallel complete of the same version:
            // re-read and answer with the current state.
            await transaction.RollbackAsync(ct);
            var again = await _context.ModelTextures
                .AsNoTracking()
                .Where(t => t.model_id == modelId && t.version == version)
                .ToListAsync(ct);
            return again.Count > 0 && again.All(r => r.status == TextureStatus.Applied)
                ? ServiceResult<CompleteTextureResponse>.Ok(
                    new CompleteTextureResponse(version, TextureStatus.Applied.ToString(), model.status.ToString()))
                : ServiceResult<CompleteTextureResponse>.Conflict(
                    "model_not_ready", "Сохранение уже обрабатывается.");
        }

        // Rebuild request + status change in ONE transaction: the EF Outbox
        // stores TextureUpdated in the same database transaction (ADR 0023).
        _context.ChangeTracker.Clear();
        var tracked = await _context.Models.FirstAsync(m => m.id == modelId, ct);
        var applied = await _context.ModelTextures
            .Where(t => t.model_id == modelId && t.version == version)
            .OrderBy(t => t.material_index)
            .ToListAsync(ct);
        if (applied.Count == 0 || applied.Any(a => a.status != TextureStatus.Applied))
        {
            await transaction.RollbackAsync(ct);
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "texture_invalid", "Не удалось зафиксировать версию текстуры.");
        }

        await _publisher.PublishTextureUpdatedAsync(tracked, applied, ct);
        tracked.MoveTo(Domain.ModelStatus.Processing);
        await _context.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);

        _logger.LogInformation(
            ">>> [PAINT] Texture v{Version} of model {ModelId} applied ({Count} material(s)); rebuild queued",
            version, modelId, applied.Count);

        return ServiceResult<CompleteTextureResponse>.Ok(
            new CompleteTextureResponse(version, TextureStatus.Applied.ToString(), tracked.status.ToString()));
    }

    /// <summary>
    /// Validates one uploaded PNG of a version: size, PNG magic + IHDR, the
    /// declared dimensions and the per-mode limit. Returns the failure to pass
    /// through, or a success once the row carries the verified numbers.
    /// </summary>
    private async Task<ServiceResult<ModelTexture>> VerifyUploadAsync(
        ModelTexture row, CancellationToken ct)
    {
        var size = await _files.GetObjectSizeAsync(row.object_key, ct);
        if (size is null)
        {
            return ServiceResult<ModelTexture>.Conflict(
                "missing_object", "Файл ещё не загружен в хранилище.");
        }

        if (size > _limits.Textures.MaxUploadBytes)
        {
            return ServiceResult<ModelTexture>.Conflict(
                "texture_too_large",
                $"Файл больше допустимого ({_limits.Textures.MaxUploadBytes / (1024 * 1024)} МБ).");
        }

        // PNG magic + IHDR: the client is untrusted, so the real image type and
        // the real dimensions are read from the bytes, never from the request
        // (a PNG "bomb" is rejected here, before any decoding).
        var header = await _files.ReadObjectHeadAsync(row.object_key, HeaderBytes, ct);
        var png = ParsePngHeader(header);
        if (png is null)
        {
            return ServiceResult<ModelTexture>.Unprocessable(
                "texture_invalid", "Файл не является корректным PNG.");
        }

        if (png.Value.Width > _limits.MaxTextureDimension || png.Value.Height > _limits.MaxTextureDimension)
        {
            return ServiceResult<ModelTexture>.Conflict(
                "texture_dimension_exceeded",
                $"Максимальный размер текстуры — {_limits.MaxTextureDimension}×{_limits.MaxTextureDimension}.");
        }

        if (png.Value.Width != row.width || png.Value.Height != row.height)
        {
            return ServiceResult<ModelTexture>.Unprocessable(
                "texture_invalid", "Размеры PNG не совпадают с заявленными.");
        }

        row.size_bytes = size.Value;
        return ServiceResult<ModelTexture>.Ok(row);
    }

    public async Task<ServiceResult<CompleteTextureResponse>> RestoreAsync(
        Guid modelId, string ownerId, int version, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Модель не найдена.");
        }

        if (model.status != Domain.ModelStatus.Ready)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "model_not_ready", "Модель занята обработкой: дождитесь завершения.");
        }

        var sources = await _context.ModelTextures
            .AsNoTracking()
            .Where(t => t.model_id == modelId && t.version == version)
            .OrderBy(t => t.material_index)
            .ToListAsync(ct);
        if (sources.Count == 0 || sources.Any(t => t.status == TextureStatus.Pending))
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Версия не найдена.");
        }

        var currentVersion = await _context.ModelTextures
            .Where(t => t.model_id == modelId)
            .Select(t => (int?)t.version)
            .MaxAsync(ct) ?? 0;
        var next = currentVersion + 1;

        using var transaction = await _context.Database.BeginTransactionAsync(ct);
        await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Superseded', updated_at = now()
WHERE model_id = {modelId} AND status = 'Applied'");

        // Versions are immutable: the rollback reuses the saved objects of every
        // material of the source version and records where they came from.
        foreach (var source in sources)
        {
            _context.ModelTextures.Add(new ModelTexture
            {
                id = Guid.NewGuid(),
                model_id = modelId,
                version = next,
                material_index = source.material_index,
                kind = source.kind,
                status = TextureStatus.Superseded,
                object_key = source.object_key,
                size_bytes = source.size_bytes,
                width = source.width,
                height = source.height,
                restored_from_version = source.version,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            });
        }
        await _context.SaveChangesAsync(ct);
        // The new rows are inserted as Superseded and promoted to Applied only
        // after they exist (one UPDATE, so the whole version is applied at once).
        await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Applied', updated_at = now()
WHERE model_id = {modelId} AND version = {next}");

        var tracked = await _context.Models.FirstAsync(m => m.id == modelId, ct);
        var applied = await _context.ModelTextures
            .Where(t => t.model_id == modelId && t.version == next)
            .OrderBy(t => t.material_index)
            .ToListAsync(ct);
        await _publisher.PublishTextureUpdatedAsync(tracked, applied, ct);
        tracked.MoveTo(Domain.ModelStatus.Processing);
        await _context.SaveChangesAsync(ct);
        await transaction.CommitAsync(ct);

        _logger.LogInformation(
            ">>> [PAINT] Model {ModelId} restored version {Source} as v{Version}; rebuild queued",
            modelId, version, next);

        return ServiceResult<CompleteTextureResponse>.Ok(
            new CompleteTextureResponse(next, TextureStatus.Applied.ToString(), tracked.status.ToString()));
    }

    public async Task<ServiceResult<string>> GetDownloadUrlAsync(
        Guid modelId, string ownerId, int version, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            return ServiceResult<string>.NotFound("Модель не найдена.");
        }

        var row = await _context.ModelTextures
            .AsNoTracking()
            .Where(t => t.model_id == modelId && t.version == version)
            .OrderBy(t => t.material_index)
            .FirstOrDefaultAsync(ct);
        if (row is null)
        {
            return ServiceResult<string>.NotFound("Версия текстуры не найдена.");
        }

        var url = await _files.GetFileUrlAsync(row.object_key, ct);
        return ServiceResult<string>.Ok(url);
    }

    /// <summary>Object key layout is part of the contract (ADR 0010 §10).</summary>
    public static string ObjectKey(string ownerId, Guid modelId, int version, int materialIndex) =>
        $"{ownerId}/{modelId}/textures/v{version}/m{materialIndex}.png";

    private Task<Model?> OwnedModelAsync(Guid modelId, string ownerId, CancellationToken ct) =>
        _context.Models.FirstOrDefaultAsync(m => m.id == modelId && m.owner_id == ownerId, ct);

    /// <summary>
    /// Parses the PNG signature and the IHDR dimensions. Returns null when the
    /// bytes are not a PNG or the IHDR is malformed/short (the caller answers
    /// 422). This is the only image inspection slice 1 needs: the real decode
    /// happens in Processing, inside its sandbox (ADR 0024).
    /// </summary>
    private static (int Width, int Height)? ParsePngHeader(byte[]? header)
    {
        if (header is null || header.Length < HeaderBytes)
        {
            return null;
        }

        for (var i = 0; i < PngMagic.Length; i++)
        {
            if (header[i] != PngMagic[i])
            {
                return null;
            }
        }

        // 8 signature + [4 length][4 "IHDR"] then width/height as big-endian u32.
        if (header[12] != 'I' || header[13] != 'H' || header[14] != 'D' || header[15] != 'R')
        {
            return null;
        }

        var width = ReadBigEndianInt32(header, 16);
        var height = ReadBigEndianInt32(header, 20);
        return width > 0 && height > 0 ? (width, height) : null;
    }

    private static int ReadBigEndianInt32(byte[] bytes, int offset) =>
        (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];

    private static TextureDto ToDto(ModelTexture row, string? url) => new(
        row.id, row.version, row.material_index, row.kind, row.status.ToString(), row.width, row.height,
        row.size_bytes, row.restored_from_version, row.pinned, row.created_at, url);
}
