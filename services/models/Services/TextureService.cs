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

        if (request.Width <= 0 || request.Height <= 0)
        {
            return ServiceResult<CreateTextureResponse>.BadRequest(
                "texture_invalid", "Не указаны размеры текстуры.");
        }

        if (request.Width > _limits.MaxTextureDimension || request.Height > _limits.MaxTextureDimension)
        {
            // Slice 1: 4096 is refused on purpose (ADR 0010 §7) — it needs an
            // explicit user confirmation and a memory warning, slice 2.
            return ServiceResult<CreateTextureResponse>.Conflict(
                "texture_dimension_exceeded",
                $"Максимальный размер текстуры — {_limits.MaxTextureDimension}×{_limits.MaxTextureDimension}.");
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
        // parallel creates may both pass, the object is swept if never completed.
        var pending = await _context.ModelTextures
            .CountAsync(t => t.model_id == modelId && t.status == TextureStatus.Pending, ct);
        if (pending >= _presigned.PendingQuota)
        {
            return ServiceResult<CreateTextureResponse>.TooMany(
                "Слишком много незавершённых сохранений. Попробуйте ещё раз.");
        }

        var version = currentVersion + 1;
        var objectKey = ObjectKey(ownerId, modelId, version);
        var row = new ModelTexture
        {
            id = Guid.NewGuid(),
            model_id = modelId,
            version = version,
            kind = "baseColor",
            status = TextureStatus.Pending,
            object_key = objectKey,
            width = request.Width,
            height = request.Height,
            created_at = DateTime.UtcNow,
            updated_at = DateTime.UtcNow,
        };
        _context.ModelTextures.Add(row);
        await _context.SaveChangesAsync(ct);

        var upload = await _files.CreatePresignedUploadAsync(objectKey, "image/png", ct);
        _logger.LogInformation(
            ">>> [PAINT] Texture v{Version} of model {ModelId} created (Pending, key {Key})",
            version, modelId, objectKey);

        return ServiceResult<CreateTextureResponse>.Ok(new CreateTextureResponse(
            row.id, version, upload.Url, upload.ExpiresAt, upload.Headers));
    }

    public async Task<ServiceResult<CompleteTextureResponse>> CompleteAsync(
        Guid modelId, string ownerId, int version, CancellationToken ct = default)
    {
        var model = await OwnedModelAsync(modelId, ownerId, ct);
        if (model is null)
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Модель не найдена.");
        }

        var row = await _context.ModelTextures
            .FirstOrDefaultAsync(t => t.model_id == modelId && t.version == version, ct);
        if (row is null)
        {
            return ServiceResult<CompleteTextureResponse>.NotFound("Версия текстуры не найдена.");
        }

        // Idempotent: a repeated complete of the CURRENT version answers with
        // its state instead of creating anything (the client may retry after a
        // network hiccup).
        if (row.status == TextureStatus.Applied)
        {
            return ServiceResult<CompleteTextureResponse>.Ok(
                new CompleteTextureResponse(row.version, row.status.ToString(), model.status.ToString()));
        }

        if (row.status != TextureStatus.Pending)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "texture_invalid", "Эта версия уже не может быть подтверждена.");
        }

        if (model.status != Domain.ModelStatus.Ready)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "model_not_ready", "Модель занята обработкой: дождитесь завершения.");
        }

        var size = await _files.GetObjectSizeAsync(row.object_key, ct);
        if (size is null)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "missing_object", "Файл ещё не загружен в хранилище.");
        }

        if (size > _limits.Textures.MaxUploadBytes)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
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
            return ServiceResult<CompleteTextureResponse>.Unprocessable(
                "texture_invalid", "Файл не является корректным PNG.");
        }

        if (png.Value.Width > _limits.MaxTextureDimension || png.Value.Height > _limits.MaxTextureDimension)
        {
            return ServiceResult<CompleteTextureResponse>.Conflict(
                "texture_dimension_exceeded",
                $"Максимальный размер текстуры — {_limits.MaxTextureDimension}×{_limits.MaxTextureDimension}.");
        }

        if (png.Value.Width != row.width || png.Value.Height != row.height)
        {
            return ServiceResult<CompleteTextureResponse>.Unprocessable(
                "texture_invalid", "Размеры PNG не совпадают с заявленными.");
        }

        using var transaction = await _context.Database.BeginTransactionAsync(ct);

        // Previous current version steps down (history is append-only, nothing
        // is deleted — ADR 0010 §11).
        await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Superseded', updated_at = now()
WHERE model_id = {modelId} AND status = 'Applied' AND version <> {version}");

        var affected = await _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""ModelTextures""
SET status = 'Applied', size_bytes = {size.Value}, width = {png.Value.Width},
    height = {png.Value.Height}, updated_at = now()
WHERE model_id = {modelId} AND version = {version} AND status = 'Pending'");
        if (affected == 0)
        {
            // Lost the race against a parallel complete of the same version:
            // re-read and answer with the current state.
            await transaction.RollbackAsync(ct);
            var again = await _context.ModelTextures
                .AsNoTracking()
                .FirstAsync(t => t.model_id == modelId && t.version == version, ct);
            return again.status == TextureStatus.Applied
                ? ServiceResult<CompleteTextureResponse>.Ok(
                    new CompleteTextureResponse(version, again.status.ToString(), model.status.ToString()))
                : ServiceResult<CompleteTextureResponse>.Conflict(
                    "model_not_ready", "Сохранение уже обрабатывается.");
        }

        // Rebuild request + status change in ONE transaction: the EF Outbox
        // stores TextureUpdated in the same database transaction (ADR 0023).
        //
        // The claimed values must be visible to the event builder: the raw
        // UPDATE above bypassed the change tracker, and a stale row would
        // publish sizeBytes = 0 (the worker's contract rejects that, and the
        // model would sit in Processing forever — found by the first real run).
        _context.ChangeTracker.Clear();
        var tracked = await _context.Models.FirstAsync(m => m.id == modelId, ct);
        var applied = await _context.ModelTextures.FirstAsync(
            t => t.model_id == modelId && t.version == version, ct);
        if (applied.status != TextureStatus.Applied || applied.size_bytes <= 0)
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
            ">>> [PAINT] Texture v{Version} of model {ModelId} applied; rebuild queued",
            version, modelId);

        return ServiceResult<CompleteTextureResponse>.Ok(
            new CompleteTextureResponse(version, TextureStatus.Applied.ToString(), tracked.status.ToString()));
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

        var source = await _context.ModelTextures
            .AsNoTracking()
            .FirstOrDefaultAsync(t => t.model_id == modelId && t.version == version, ct);
        if (source is null || source.status == TextureStatus.Pending)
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

        var row = new ModelTexture
        {
            id = Guid.NewGuid(),
            model_id = modelId,
            version = next,
            kind = source.kind,
            status = TextureStatus.Applied,
            object_key = source.object_key,
            size_bytes = source.size_bytes,
            width = source.width,
            height = source.height,
            restored_from_version = source.version,
            created_at = DateTime.UtcNow,
            updated_at = DateTime.UtcNow,
        };
        _context.ModelTextures.Add(row);
        await _context.SaveChangesAsync(ct);

        var tracked = await _context.Models.FirstAsync(m => m.id == modelId, ct);
        var applied = await _context.ModelTextures.FirstAsync(
            t => t.model_id == modelId && t.version == next, ct);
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
            .FirstOrDefaultAsync(t => t.model_id == modelId && t.version == version, ct);
        if (row is null)
        {
            return ServiceResult<string>.NotFound("Версия текстуры не найдена.");
        }

        var url = await _files.GetFileUrlAsync(row.object_key, ct);
        return ServiceResult<string>.Ok(url);
    }

    /// <summary>Object key layout is part of the contract (ADR 0010 §10).</summary>
    public static string ObjectKey(string ownerId, Guid modelId, int version) =>
        $"{ownerId}/{modelId}/textures/v{version}/baseColor.png";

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
        row.id, row.version, row.kind, row.status.ToString(), row.width, row.height,
        row.size_bytes, row.restored_from_version, row.pinned, row.created_at, url);
}
