using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Workers;

/// <summary>
/// Retention pass for painted textures (step 6.5a, ADR 0010 §11).
///
/// Two things are cleaned, both batched and both S3-safe (a failed delete is
/// logged and the row is kept, so the next tick retries):
///
/// 1. <c>Pending</c> rows whose presigned PUT was never confirmed (the object
///    may exist — an abandoned upload — and is deleted with the row);
/// 2. <c>Superseded</c> rows beyond <see cref="TextureOptions.KeepVersions"/>,
///    oldest first. The ORIGINAL texture of the model is not a row here, so it
///    is never touched (ADR 0010 §11), and <c>Applied</c>/<c>Pinned</c> rows are
///    never removed.
///
/// A version row owns up to three objects since 6.5c-1: the painted PNG
/// (<c>object_key</c>), its rebuilt GLB (<c>glb_key</c>) and its preview
/// (<c>preview_key</c>). All of them are deleted together with the row —
/// otherwise every pruned version would leave <c>processed/v{N}/model.glb</c>
/// and <c>preview/v{N}/preview.webp</c> behind (decision 2026-12-13).
/// </summary>
public sealed class TextureRetentionService
{
    private const int BatchSize = 100;

    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly IUserLimits _limits;
    private readonly ILogger<TextureRetentionService> _logger;

    public TextureRetentionService(
        AppDbContext context,
        IFileStorageService fileStorage,
        IUserLimits limits,
        ILogger<TextureRetentionService> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _limits = limits;
        _logger = logger;
    }

    /// <summary>Removes expired Pending rows; returns how many were removed.</summary>
    public async Task<int> SweepPendingAsync(CancellationToken cancellationToken = default)
    {
        var cutoff = DateTime.UtcNow.AddMinutes(-_limits.Textures.PendingExpiryMinutes);
        var removed = 0;

        while (true)
        {
            var batch = await _context.ModelTextures
                .Where(t => t.status == TextureStatus.Pending && t.created_at < cutoff)
                .OrderBy(t => t.created_at)
                .Take(BatchSize)
                .ToListAsync(cancellationToken);
            if (batch.Count == 0)
            {
                return removed;
            }

            var progressed = false;
            foreach (var row in batch)
            {
                try
                {
                    await TextureRowObjects.DeleteAsync(_fileStorage, row, cancellationToken);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(
                        ex, ">>> [PAINT] Pending texture object {Key} not deleted; will retry", row.object_key);
                    continue;
                }

                _context.ModelTextures.Remove(row);
                progressed = true;
                removed++;
            }

            if (!progressed)
            {
                return removed;
            }

            await _context.SaveChangesAsync(cancellationToken);
        }
    }

    /// <summary>
    /// Prunes Superseded versions beyond the keep limit, oldest first, per model.
    /// Applied and Pinned rows are never candidates. Returns removed count.
    /// </summary>
    public async Task<int> PruneSupersededAsync(CancellationToken cancellationToken = default)
    {
        var keep = Math.Max(1, _limits.KeepVersions);
        var removed = 0;

        var modelIds = await _context.ModelTextures
            .Where(t => t.status == TextureStatus.Superseded)
            .Select(t => t.model_id)
            .Distinct()
            .ToListAsync(cancellationToken);

        foreach (var modelId in modelIds)
        {
            var superseded = await _context.ModelTextures
                .Where(t => t.model_id == modelId && t.status == TextureStatus.Superseded)
                .OrderByDescending(t => t.version)
                .ToListAsync(cancellationToken);
            if (superseded.Count <= keep)
            {
                continue;
            }

            foreach (var row in superseded.Skip(keep))
            {
                try
                {
                    await TextureRowObjects.DeleteAsync(_fileStorage, row, cancellationToken);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(
                        ex, ">>> [PAINT] Old texture object {Key} not deleted; will retry", row.object_key);
                    continue;
                }

                _context.ModelTextures.Remove(row);
                removed++;
            }
        }

        if (removed > 0)
        {
            await _context.SaveChangesAsync(cancellationToken);
            _logger.LogInformation(">>> [PAINT] Pruned {Count} superseded texture versions", removed);
        }

        return removed;
    }
}

/// <summary>
/// Deletes every S3 object owned by one texture row: the painted PNG
/// (<see cref="ModelTexture.object_key"/>), its rebuilt GLB
/// (<see cref="ModelTexture.glb_key"/>) and its preview
/// (<see cref="ModelTexture.preview_key"/>, added in step 6.5c-1).
///
/// The first failure aborts the row, so the database row survives and the next
/// tick retries — a row without objects is recoverable, an object without a row
/// is a leak (decision 2026-12-13: version objects follow the same retention as
/// the PNG, original and Pinned versions are never touched).
/// </summary>
internal static class TextureRowObjects
{
    public static async Task DeleteAsync(
        IFileStorageService fileStorage, ModelTexture row, CancellationToken cancellationToken)
    {
        await fileStorage.DeleteObjectAsync(row.object_key, cancellationToken);
        if (!string.IsNullOrWhiteSpace(row.glb_key))
        {
            await fileStorage.DeleteObjectAsync(row.glb_key, cancellationToken);
        }
        if (!string.IsNullOrWhiteSpace(row.preview_key))
        {
            await fileStorage.DeleteObjectAsync(row.preview_key, cancellationToken);
        }
    }
}
