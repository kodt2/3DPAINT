using ThreePaint.Models.Domain;
using ThreePaint.Models.Options;
using Microsoft.EntityFrameworkCore;

namespace ThreePaint.Models.Workers;

/// <summary>
/// One pass of the Processing-timeout sweep (step 6.1, ADR 0023).
///
/// A model can stay in Processing forever if the ModelUploaded event was lost
/// (broker restart during a publish, a message rejected by the broker, a
/// worker crash after the ack). The consumer path cannot cover that: nothing
/// arrives. This sweep is the net:
///
///  * every <c>PROCESSING_TIMEOUT_MINUTES</c> (default 30) a pass looks for
///    models that have been Processing longer than that and moves them to
///    Failed with the failure code <c>processing_timeout</c>;
///  * the transition is a conditional UPDATE on (status, updated_at), so a
///    worker that finishes at the same moment always wins: either the event
///    moves the model to Ready (the sweep then updates nothing), or the sweep
///    fails it and the late event is consumed as stale by the consumer;
///  * the failure is retryable (<c>processing_timeout</c> is not in the
///    non-retryable set), so POST /api/models/{id}/retry re-queues the model
///    as soon as the model is Failed.
///
/// The pass is batched like the Pending cleanup, and one bad row never stops
/// it.
/// </summary>
public class StaleProcessingCleanupService
{
    /// <summary>Failure code of a model that spent too long in Processing.</summary>
    public const string ProcessingTimeoutCode = "processing_timeout";

    private const int BatchSize = 100;

    private static readonly string FailureReason =
        "Обработка заняла слишком много времени. Попробуйте запустить её ещё раз.";

    private readonly AppDbContext _context;
    private readonly MessagingOptions _messaging;
    private readonly ILogger<StaleProcessingCleanupService> _logger;

    public StaleProcessingCleanupService(
        AppDbContext context,
        MessagingOptions messaging,
        ILogger<StaleProcessingCleanupService> logger)
    {
        _context = context;
        _messaging = messaging;
        _logger = logger;
    }

    /// <summary>Fails every model that has been Processing longer than the timeout.</summary>
    public async Task<int> RunOnceAsync(CancellationToken cancellationToken = default)
    {
        // The cutoff is computed from the same clock the rows are written
        // with (UTC), and the timeout is read on every pass so a config change
        // applies without a restart.
        var cutoff = DateTime.UtcNow.AddMinutes(-_messaging.ProcessingTimeoutMinutes);
        var failed = 0;

        while (true)
        {
            var batch = await _context.Models
                .Where(m => m.status == ModelStatus.Processing && m.updated_at < cutoff)
                .OrderBy(m => m.updated_at)
                .Take(BatchSize)
                .Select(m => new { m.id, m.owner_id, m.updated_at })
                .ToListAsync(cancellationToken);
            if (batch.Count == 0)
            {
                return failed;
            }

            var failedInBatch = 0;
            foreach (var row in batch)
            {
                try
                {
                    ModelStatusMachine.ValidateTransition(ModelStatus.Processing, ModelStatus.Failed);

                    // Conditional on the state we read: a model the worker
                    // finished in the meantime is Ready and this UPDATE
                    // touches nothing; a model that was re-queued by a retry
                    // has a fresh updated_at and is not stale any more. The
                    // deadline (not the exact timestamp) is the condition —
                    // microsecond rounding must never decide the outcome.
                    var affected = await _context.Database.ExecuteSqlInterpolatedAsync(
                        $"""
                         UPDATE "Models"
                         SET status = {"Failed"},
                             failure_code = {ProcessingTimeoutCode},
                             failure_reason = {FailureReason},
                             updated_at = {DateTime.UtcNow}
                         WHERE id = {row.id}
                           AND status = {"Processing"}
                           AND updated_at < {cutoff}
                         """,
                        cancellationToken);

                    if (affected == 1)
                    {
                        failed++;
                        failedInBatch++;
                        _logger.LogWarning(
                            ">>> [TIMEOUT] Model {ModelId} (owner {OwnerId}) was Processing since {UpdatedAt:u}; marked Failed ({FailureCode})",
                            row.id, row.owner_id, row.updated_at, ProcessingTimeoutCode);
                    }
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    _logger.LogError(
                        ex,
                        ">>> [TIMEOUT] Could not fail stale model {ModelId}; the next pass retries",
                        row.id);
                }
            }

            // No progress at all (e.g. the database is rejecting the writes):
            // stop the pass instead of looping on the same batch.
            if (failedInBatch == 0)
            {
                return failed;
            }

            if (batch.Count < BatchSize)
            {
                return failed;
            }
        }
    }
}
