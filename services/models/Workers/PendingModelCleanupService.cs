using ThreePaint.Models.Domain;
using ThreePaint.Models.Options;
using ThreePaint.Models.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace ThreePaint.Models.Workers;

/// <summary>
/// One pass of the expired-Pending cleanup (step 5.2, ADR 0021 §6).
///
/// A presigned PUT cannot be limited in size by SeaweedFS 4.54, so an
/// abandoned or over-limit upload can leave an object in S3 without a
/// useful DB row state. Models that stayed Pending longer than
/// PresignedUpload:PendingExpiryHours are removed: the object (if it
/// exists — S3 DELETE is a no-op when it does not) and the DB record.
///
/// The pass is batched (BATCH_SIZE per query) and resilient to S3 errors:
/// a failed delete is logged and skipped; if a whole batch makes no
/// progress the pass stops (the next tick retries), so a storage outage
/// cannot turn the worker into an infinite loop.
/// </summary>
public class PendingModelCleanupService
{
    private const int BatchSize = 100;

    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly PresignedUploadOptions _options;
    private readonly ILogger<PendingModelCleanupService> _logger;

    public PendingModelCleanupService(
        AppDbContext context,
        IFileStorageService fileStorage,
        IOptions<PresignedUploadOptions> options,
        ILogger<PendingModelCleanupService> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _options = options.Value;
        _logger = logger;
    }

    /// <summary>
    /// Removes expired Pending models. Returns the number of removed rows.
    /// </summary>
    public async Task<int> RunOnceAsync(CancellationToken cancellationToken = default)
    {
        // The deadline is computed per pass: PendingExpiryHours may be
        // configured at deploy time, and the cutoff must not pre-date the
        // pass start (a long pause must not silently extend it).
        var cutoff = DateTime.UtcNow.AddHours(-_options.PendingExpiryHours);
        var removed = 0;

        while (true)
        {
            var batch = await _context.Models
                .Where(m => m.status == ModelStatus.Pending && m.created_at < cutoff)
                .OrderBy(m => m.created_at)
                .Take(BatchSize)
                .ToListAsync(cancellationToken);
            if (batch.Count == 0)
            {
                return removed;
            }

            var removedInBatch = 0;
            foreach (var model in batch)
            {
                try
                {
                    // No-op when the object does not exist (the client never
                    // uploaded it, or a previous pass already deleted it).
                    await _fileStorage.DeleteObjectAsync(model.original_object_key, cancellationToken);
                    _context.Models.Remove(model);
                    await _context.SaveChangesAsync(cancellationToken);
                    removed++;
                    removedInBatch++;

                    _logger.LogInformation(
                        ">>> [CLEANUP] Removed expired Pending model {ModelId} (owner {OwnerId}, created {CreatedAt:u})",
                        model.id, model.owner_id, model.created_at);
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    // Resilience: one bad object must not stop the pass,
                    // but the row must be detached or the next query would
                    // re-see it in a poisoned context.
                    _logger.LogWarning(
                        ex,
                        ">>> [CLEANUP] Could not remove expired Pending model {ModelId}; it will be retried on the next pass",
                        model.id);
                    _context.Entry(model).State = EntityState.Detached;
                }
            }

            // No progress at all (e.g. S3 is down): stop the pass — the
            // next tick retries instead of looping on the same batch.
            if (removedInBatch == 0)
            {
                return removed;
            }

            if (batch.Count < BatchSize)
            {
                return removed;
            }
        }
    }
}
