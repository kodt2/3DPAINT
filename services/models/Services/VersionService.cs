using Microsoft.EntityFrameworkCore;
using ThreePaint.Models;
using ThreePaint.Models.Api;
using ThreePaint.Models.Entities;

namespace ThreePaint.Models.Services;

/// <summary>
/// Versions and downloads of a model (step 6.5c-1, ADR 0010 §10/§11).
///
/// The viewer shows the LATEST processed GLB by default and can switch to the
/// original upload or to any texture version; the library only needs the
/// version count and the "changed" badge. Everything here is owner-scoped:
/// a foreign or unknown model answers 404, never 403 (IDOR rule, ADR 0021 §6).
///
/// The processed download is gated by <see cref="IUserLimits.CanDownloadProcessed"/>
/// in ONE place — this service. The original upload is always available to its
/// owner (it is the user's own file).
/// </summary>
public interface IVersionService
{
    Task<ServiceResult<VersionsResponse>> ListAsync(
        Guid modelId, string ownerId, CancellationToken ct = default);

    Task<ServiceResult<DownloadFile>> DownloadAsync(
        Guid modelId, string ownerId, string version, string target, CancellationToken ct = default);
}

public sealed class VersionService : IVersionService
{
    /// <summary>ASCII-safe fallback name when the original is not ASCII.</summary>
    private const string FallbackBaseName = "model";

    private readonly AppDbContext _context;
    private readonly IFileStorageService _files;
    private readonly IUserLimits _limits;

    public VersionService(AppDbContext context, IFileStorageService files, IUserLimits limits)
    {
        _context = context;
        _files = files;
        _limits = limits;
    }

    public async Task<ServiceResult<VersionsResponse>> ListAsync(
        Guid modelId, string ownerId, CancellationToken ct = default)
    {
        var model = await _context.Models
            .AsNoTracking()
            .FirstOrDefaultAsync(m => m.id == modelId && m.owner_id == ownerId, ct);
        if (model is null)
        {
            return ServiceResult<VersionsResponse>.NotFound("Модель не найдена.");
        }

        var rows = await _context.ModelTextures
            .AsNoTracking()
            .Where(t => t.model_id == modelId)
            .OrderByDescending(t => t.version)
            .ToListAsync(ct);

        var current = rows.FirstOrDefault(r => r.status == TextureStatus.Applied)?.version;
        // Step 6.5c-3: a version is a SET of material rows (one PNG per painted
        // material), so the list groups them and reports how many materials the
        // version paints; the URLs are per version (GLB/preview) or per the
        // first material (the version's PNG archive).
        var versions = new List<TextureVersionDto>();
        foreach (var group in rows.GroupBy(r => r.version))
        {
            var row = group.OrderBy(r => r.material_index).First();
            versions.Add(new TextureVersionDto(
                row.version,
                row.status.ToString(),
                row.created_at,
                row.restored_from_version,
                row.version == current,
                await UrlAsync(row.preview_key, ct),
                await UrlAsync(row.glb_key, ct),
                await UrlAsync(row.object_key, ct),
                group.Count()));
        }

        var original = new OriginalVersionDto(
            model.original_file_name,
            model.size_bytes,
            model.created_at,
            await UrlAsync(model.original_object_key, ct));

        return ServiceResult<VersionsResponse>.Ok(new VersionsResponse(original, versions));
    }

    public async Task<ServiceResult<DownloadFile>> DownloadAsync(
        Guid modelId, string ownerId, string version, string target, CancellationToken ct = default)
    {
        var model = await _context.Models
            .AsNoTracking()
            .FirstOrDefaultAsync(m => m.id == modelId && m.owner_id == ownerId, ct);
        if (model is null)
        {
            return ServiceResult<DownloadFile>.NotFound("Модель не найдена.");
        }

        var baseName = SafeBaseName(model.original_file_name);

        if (string.Equals(target, "original", StringComparison.OrdinalIgnoreCase)
            || string.Equals(version, "original", StringComparison.OrdinalIgnoreCase))
        {
            // The owner's own file: always allowed.
            return await FileAsync(
                model.original_object_key,
                "model/gltf-binary",
                $"{baseName}{OriginalExtension(model.original_file_name)}",
                ct);
        }

        if (!_limits.CanDownloadProcessed)
        {
            return ServiceResult<DownloadFile>.Forbidden(
                "download_not_allowed",
                "Скачивание обработанных моделей недоступно на вашем тарифе.");
        }

        var wantsTexture = string.Equals(target, "png", StringComparison.OrdinalIgnoreCase);
        ModelTexture? row;
        if (string.Equals(version, "latest", StringComparison.OrdinalIgnoreCase))
        {
            row = await _context.ModelTextures
                .AsNoTracking()
                .Where(t => t.model_id == modelId && t.status == TextureStatus.Applied)
                .OrderByDescending(t => t.version)
                .FirstOrDefaultAsync(ct);
            if (row is null)
            {
                // No paint yet: "the processed model" is the current GLB, which
                // lives on the model row (processed/model.glb).
                if (wantsTexture)
                {
                    return ServiceResult<DownloadFile>.NotFound(
                        "У модели ещё нет сохранённой текстуры.");
                }

                return await FileAsync(
                    model.glb_object_key ?? model.original_object_key,
                    "model/gltf-binary",
                    $"{baseName}.glb",
                    ct);
            }
        }
        else if (int.TryParse(version, out var number))
        {
            row = await _context.ModelTextures
                .AsNoTracking()
                .Where(t => t.model_id == modelId && t.version == number)
                .OrderBy(t => t.material_index)
                .FirstOrDefaultAsync(ct);
            if (row is null)
            {
                return ServiceResult<DownloadFile>.NotFound("Версия не найдена.");
            }
        }
        else
        {
            return ServiceResult<DownloadFile>.BadRequest(
                "invalid_version", "Версия должна быть latest, original или номером.");
        }

        if (wantsTexture)
        {
            return await FileAsync(row.object_key, "image/png", $"{baseName}-v{row.version}.png", ct);
        }

        if (string.IsNullOrWhiteSpace(row.glb_key))
        {
            return ServiceResult<DownloadFile>.Conflict(
                "version_not_ready",
                "Эта версия ещё не пересобрана. Дождитесь завершения обработки.");
        }

        return await FileAsync(row.glb_key, "model/gltf-binary", $"{baseName}-v{row.version}.glb", ct);
    }

    private async Task<ServiceResult<DownloadFile>> FileAsync(
        string key, string contentType, string fileName, CancellationToken ct)
    {
        var bytes = await _files.ReadObjectAsync(key, ct);
        return bytes is null
            ? ServiceResult<DownloadFile>.NotFound("Файл не найден в хранилище.")
            : ServiceResult<DownloadFile>.Ok(new DownloadFile(bytes, contentType, fileName));
    }

    private async Task<string?> UrlAsync(string? key, CancellationToken ct) =>
        string.IsNullOrWhiteSpace(key) ? null : await _files.GetFileUrlAsync(key, ct);

    /// <summary>
    /// File name without directory tricks and without non-ASCII characters (the
    /// Content-Disposition header is quoted ASCII). The original name is kept
    /// for the extension.
    /// </summary>
    internal static string SafeBaseName(string? originalFileName)
    {
        var name = string.IsNullOrWhiteSpace(originalFileName) ? FallbackBaseName : originalFileName;
        var dot = name.LastIndexOf('.');
        if (dot > 0)
        {
            name = name[..dot];
        }

        var cleaned = new string(name
            .Where(ch => ch < 128 && (char.IsLetterOrDigit(ch) || ch is '-' or '_' or '.'))
            .ToArray())
            .Trim('-', '_', '.');

        return string.IsNullOrWhiteSpace(cleaned) ? FallbackBaseName : cleaned;
    }

    private static string OriginalExtension(string? originalFileName)
    {
        var dot = originalFileName?.LastIndexOf('.') ?? -1;
        return dot >= 0 ? originalFileName![dot..].ToLowerInvariant() : ".glb";
    }
}
