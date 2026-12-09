using ThreePaint.Models.Domain;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Options;
using Microsoft.EntityFrameworkCore;

namespace ThreePaint.Models.Services;

/// <summary>The outcome of POST /api/models/{id}/retry (step 6.1).</summary>
public enum RetryOutcome
{
    /// <summary>The model was re-queued (or re-finalized in the TEMP mode).</summary>
    Accepted,

    /// <summary>The id is missing or belongs to another owner (no existence leak).</summary>
    NotFound,

    /// <summary>The state does not allow a retry right now (with the reason).</summary>
    Conflict,

    /// <summary>Unexpected failure while re-queueing.</summary>
    Failed,
}

public sealed record RetryResult(
    RetryOutcome Outcome,
    string? Status = null,
    string? Detail = null,
    string? FailureCode = null)
{
    public static RetryResult Accepted(string status) => new(RetryOutcome.Accepted, Status: status);
    public static RetryResult NotFound() => new(RetryOutcome.NotFound);

    public static RetryResult Conflict(string detail, string? failureCode = null)
        => new(RetryOutcome.Conflict, Detail: detail, FailureCode: failureCode);

    public static RetryResult Internal(string detail) => new(RetryOutcome.Failed, Detail: detail);
}

/// <summary>
/// Retries a Failed model, or a Processing one that is stuck longer than
/// <c>PROCESSING_STUCK_TIMEOUT_SECONDS</c> (step 6.1, ADR 0023).
///
/// Rules:
/// * only Failed or a stuck Processing may be retried — everything else is a
///   409 with an explanation;
/// * a failure the worker cannot fix by repeating it (not a GLB, size
///   mismatch, over the limits) is a permanent 409 with the failure code;
/// * the transition is a conditional UPDATE on (status, updated_at), so two
///   parallel requests publish exactly ONE ModelUploaded event.
/// </summary>
public class ModelRetryService : IModelRetryService
{
    /// <summary>Failure codes a retry cannot fix — the upload/model itself is invalid.</summary>
    public static readonly IReadOnlySet<string> NonRetryableCodes = new HashSet<string>(StringComparer.Ordinal)
    {
        "not_glb",
        "size_mismatch",
        "corrupt",
        "limits_exceeded",
        "file_too_large",
        "limit_exceeded",
        "unsupported_extension",
        "unsupported_compression",
    };

    private readonly AppDbContext _context;
    private readonly IModelEventPublisher _eventPublisher;
    private readonly ISynchronousFinalizer _synchronousFinalizer;
    private readonly MessagingOptions _messaging;
    private readonly ILogger<ModelRetryService> _logger;

    public ModelRetryService(
        AppDbContext context,
        IModelEventPublisher eventPublisher,
        ISynchronousFinalizer synchronousFinalizer,
        MessagingOptions messaging,
        ILogger<ModelRetryService> logger)
    {
        _context = context;
        _eventPublisher = eventPublisher;
        _synchronousFinalizer = synchronousFinalizer;
        _messaging = messaging;
        _logger = logger;
    }

    public async Task<RetryResult> RetryAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default)
    {
        // Owner scope in the same WHERE clause as the id (IDOR rule).
        var model = await _context.Models
            .Where(m => m.id == modelId && m.owner_id == ownerId)
            .AsNoTracking()
            .FirstOrDefaultAsync(cancellationToken);
        if (model is null)
        {
            return RetryResult.NotFound();
        }

        if (model.status == ModelStatus.Failed
            && model.failure_code is { Length: > 0 } code
            && NonRetryableCodes.Contains(code))
        {
            return RetryResult.Conflict(
                $"Эту модель нельзя обработать повторно: {model.failure_reason ?? code}",
                code);
        }

        var expected = model.status;
        if (expected is not (ModelStatus.Failed or ModelStatus.Processing))
        {
            return RetryResult.Conflict(expected == ModelStatus.Pending
                ? "Загрузка ещё не завершена — сначала вызовите complete."
                : "Модель уже успешно обработана.");
        }

        if (expected == ModelStatus.Processing
            && (DateTime.UtcNow - model.updated_at).TotalSeconds < _messaging.ProcessingStuckTimeoutSeconds)
        {
            return RetryResult.Conflict("Модель ещё обрабатывается — повтор не нужен.");
        }

        return _messaging.FinalizeWithoutProcessor
            ? await RetrySynchronouslyAsync(model, expected, cancellationToken)
            : await RetryAsynchronouslyAsync(model, expected, cancellationToken);
    }

    /// <summary>
    /// TEMP mode (MODELS_FINALIZE_WITHOUT_PROCESSOR): claim the retry, then run
    /// the same synchronous finalization the complete flow uses.
    /// </summary>
    private async Task<RetryResult> RetrySynchronouslyAsync(
        Entities.Model model,
        ModelStatus expected,
        CancellationToken cancellationToken)
    {
        var claimed = await ClaimAsync(model, expected, cancellationToken);
        if (!claimed)
        {
            return RetryResult.Conflict("Состояние модели только что изменилось — обновите список.");
        }

        var result = await _synchronousFinalizer.FinalizeAsync(model.id, model.owner_id, cancellationToken);
        return result.StatusCode switch
        {
            200 => RetryResult.Accepted(result.Status ?? ModelStatus.Ready.ToString()),
            404 => RetryResult.NotFound(),
            409 => RetryResult.Conflict(result.Detail ?? "Повтор отклонён.", result.FailureCode),
            _ => RetryResult.Internal(result.Detail ?? "Не удалось повторить обработку."),
        };
    }

    /// <summary>
    /// The asynchronous path: one transaction carries the conditional retry
    /// UPDATE and the ModelUploaded event (EF Outbox), so a lost race means no
    /// event at all and the winner publishes exactly one.
    /// </summary>
    private async Task<RetryResult> RetryAsynchronouslyAsync(
        Entities.Model model,
        ModelStatus expected,
        CancellationToken cancellationToken)
    {
        try
        {
            await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

            if (!await ClaimTrackedAsync(model, expected, cancellationToken))
            {
                await transaction.RollbackAsync(cancellationToken);
                return RetryResult.Conflict("Состояние модели только что изменилось — обновите список.");
            }

            var fresh = await _context.Models.FirstAsync(m => m.id == model.id, cancellationToken);

            var publisher = _eventPublisher;
            await publisher.PublishUploadedAsync(fresh, cancellationToken);

            fresh.MoveTo(ModelStatus.Processing);

            // The outbox rows of the publish and the status change are written
            // by this SaveChanges — one transaction, delivered after the commit.
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            _logger.LogInformation(
                ">>> [RETRY] Model {ModelId} re-queued for processing (was {PreviousStatus})",
                model.id, expected);
            return RetryResult.Accepted(ModelStatus.Processing.ToString());
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, ">>> [RETRY] Re-queueing model {ModelId} failed", model.id);
            await MarkFailedBestEffortAsync(model.id, "enqueue_failed", cancellationToken);
            return RetryResult.Internal("Не удалось поставить модель в очередь обработки. Попробуйте ещё раз.");
        }
    }

    /// <summary>
    /// Atomic conditional claim: only the caller that observes the exact
    /// (status, updated_at) pair it read wins. Returns false in the TEMP mode
    /// path as well (raw UPDATE, no tracking).
    /// </summary>
    private async Task<bool> ClaimAsync(
        Entities.Model model,
        ModelStatus expected,
        CancellationToken cancellationToken)
    {
        var now = DateTime.UtcNow;
        var affected = await _context.Database.ExecuteSqlInterpolatedAsync(
            $"""
             UPDATE "Models"
             SET status = {"Uploaded"},
                 failure_code = NULL,
                 failure_reason = NULL,
                 updated_at = {now}
             WHERE id = {model.id}
               AND owner_id = {model.owner_id}
               AND status = {expected.ToString()}
               AND updated_at = {model.updated_at}
             """,
            cancellationToken);
        return affected == 1;
    }

    /// <summary>
    /// Same claim, but keeps the EF entity in sync for the transaction that
    /// also writes the outbox rows (a tracked MoveTo afterwards).
    /// </summary>
    private async Task<bool> ClaimTrackedAsync(
        Entities.Model model,
        ModelStatus expected,
        CancellationToken cancellationToken)
    {
        var claimed = await ClaimAsync(model, expected, cancellationToken);
        if (claimed)
        {
            _context.ChangeTracker.Clear();
        }

        return claimed;
    }

    private async Task MarkFailedBestEffortAsync(Guid modelId, string code, CancellationToken cancellationToken)
    {
        try
        {
            var current = await _context.Models.FirstOrDefaultAsync(m => m.id == modelId, cancellationToken);
            if (current is not null && current.status == ModelStatus.Uploaded)
            {
                current.MoveTo(ModelStatus.Failed, code,
                    "Не удалось поставить модель в очередь обработки. Попробуйте ещё раз.");
                await _context.SaveChangesAsync(cancellationToken);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, ">>> [RETRY] Failed to persist the Failed state of model {ModelId}", modelId);
        }
    }
}
