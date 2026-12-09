using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Options;
using MassTransit;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace ThreePaint.Models.Services;

/// <summary>
/// The outcome of POST /api/models/{id}/complete (step 5.2, ADR 0021).
/// The controller maps this to the HTTP status / ProblemDetails, so the
/// service stays transport-agnostic and testable.
/// </summary>
public sealed record CompleteResult(
    int StatusCode,
    string? Status = null,
    string? Detail = null,
    string? FailureCode = null)
{
    /// <summary>200: the model is in the given state (success or an idempotent re-call).</summary>
    public static CompleteResult Success(string status)
        => new(200, Status: status);

    /// <summary>404: the id is missing or belongs to another owner (no existence leak).</summary>
    public static CompleteResult NotFound()
        => new(404, Detail: "Model not found.");

    /// <summary>409: the state or the object does not allow completion right now.</summary>
    public static CompleteResult Conflict(string detail, string failureCode)
        => new(409, Detail: detail, FailureCode: failureCode);

    /// <summary>422: the uploaded object violates the rules; the model is Failed.</summary>
    public static CompleteResult Unprocessable(string detail, string failureCode)
        => new(422, Detail: detail, FailureCode: failureCode);

    /// <summary>500: the request failed before or during finalization.</summary>
    public static CompleteResult Internal(string detail)
        => new(500, Detail: detail);
}

/// <summary>
/// Completes a presigned upload (step 5.2, ADR 0021).
///
/// Flow for a Pending model:
///  1. the object must exist (S3 HEAD) — missing is retryable (409, the
///     model stays Pending so the client can upload and re-call complete);
///  2. the actual size must equal the declared size and fit the limit —
///     the presigned PUT itself cannot limit the size on SeaweedFS 4.54
///     (ADR 0021 §3);
///  3. the first 12 bytes must be a valid GLB container header;
///  4. an atomic conditional UPDATE claims Pending → Uploaded (size_bytes
///     becomes the actual size — TD-32);
///  5. the model is handed over to the processing pipeline: Uploaded →
///     Processing and the ModelUploaded event commit in ONE transaction
///     (EF Outbox, ADR 0023 §Outbox); the Processing worker answers with
///     ModelProcessed/ModelProcessingFailed, which the consumers of this
///     service apply idempotently. TEMP (step 6.1) while
///     MODELS_FINALIZE_WITHOUT_PROCESSOR=true the same request finalizes the
///     model synchronously (ADR 0021 §5).
///
/// Violations at steps 1–3 fail the model (Pending → Failed, via
/// ModelStatusMachine), delete the object and return 422 with a stable
/// failure code. Concurrency: the conditional UPDATEs make parallel
/// complete calls produce a single result and no duplicate side effects.
/// </summary>
public class UploadCompletionService : IUploadCompletionService
{
    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly IServiceProvider _services;
    private readonly ISynchronousFinalizer _synchronousFinalizer;
    private readonly MessagingOptions _messaging;
    private readonly long _maxUploadBytes;
    private readonly ILogger<UploadCompletionService> _logger;

    public UploadCompletionService(
        AppDbContext context,
        IFileStorageService fileStorage,
        IServiceProvider services,
        ISynchronousFinalizer synchronousFinalizer,
        MessagingOptions messaging,
        IOptions<UploadOptions> uploadOptions,
        ILogger<UploadCompletionService> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _services = services;
        _synchronousFinalizer = synchronousFinalizer;
        _messaging = messaging;
        _maxUploadBytes = uploadOptions.Value.MaxBytes;
        _logger = logger;
    }

    public async Task<CompleteResult> CompleteAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default)
    {
        // Owner scope in the same WHERE clause as the id (IDOR rule, the
        // same as GET/DELETE): a foreign id is indistinguishable from a
        // missing one.
        var model = await _context.Models
            .Where(m => m.id == modelId && m.owner_id == ownerId)
            .AsNoTracking()
            .FirstOrDefaultAsync(cancellationToken);
        if (model is null)
        {
            return CompleteResult.NotFound();
        }

        // Idempotent re-calls: the model is already on its way or done
        // (a parallel complete won the race, or the client retries).
        if (model.status is ModelStatus.Uploaded or ModelStatus.Processing or ModelStatus.Ready)
        {
            return CompleteResult.Success(model.status.ToString());
        }

        if (model.status == ModelStatus.Failed)
        {
            return CompleteResult.Conflict(
                model.failure_reason ?? "Model was not accepted.",
                model.failure_code ?? "unknown");
        }

        // --- Pending: validate the uploaded object -----------------------

        var actualSize = await _fileStorage.GetObjectSizeAsync(model.original_object_key, cancellationToken);
        if (actualSize is null)
        {
            // Retryable: the object is not there yet (the client has not
            // uploaded it, or the presigned URL expired). The model stays
            // Pending — upload it and call complete again (ADR 0021 §4).
            return CompleteResult.Conflict(
                "Файл ещё не загружен в хранилище. Загрузите его по uploadUrl и повторите complete.",
                "missing_object");
        }

        // The object size is the security-relevant check: the presigned PUT
        // cannot limit it (ADR 0021 §3), so it must equal the declared size
        // (validated against MAX_UPLOAD_BYTES at create) exactly.
        if (actualSize != model.size_bytes || actualSize > _maxUploadBytes)
        {
            await MarkFailedAsync(
                model, ModelStatus.Pending, "size_mismatch",
                "Размер файла не совпадает с объявленным при создании модели.",
                cancellationToken);
            return CompleteResult.Unprocessable(
                "Размер файла не совпадает с объявленным. Модель отклонена.",
                "size_mismatch");
        }

        var head = await _fileStorage.ReadObjectHeadAsync(
            model.original_object_key, PresignedUploadValidator.GlbHeaderSize, cancellationToken);
        var glbError = PresignedUploadValidator.ValidateGlbHeader(head, actualSize.Value);
        if (glbError is not null)
        {
            await MarkFailedAsync(model, ModelStatus.Pending, "not_glb", glbError, cancellationToken);
            return CompleteResult.Unprocessable(glbError, "not_glb");
        }

        // --- Atomic claim: exactly one parallel complete wins ------------

        // The machine stays the single point that validates transitions;
        // the conditional UPDATE is the atomic execution (a lost race
        // means the state changed under us — re-read and answer with the
        // current state).
        ModelStatusMachine.ValidateTransition(ModelStatus.Pending, ModelStatus.Uploaded);
        var claimed = await ClaimAsync(
            modelId, ownerId, "Pending", "Uploaded",
            sizeBytes: actualSize.Value,
            failureCode: null,
            failureReason: null,
            cancellationToken);
        if (claimed == 0)
        {
            var current = await _context.Models
                .Where(m => m.id == modelId && m.owner_id == ownerId)
                .AsNoTracking()
                .FirstOrDefaultAsync(cancellationToken);
            return current is null
                ? CompleteResult.NotFound()
                : CompleteResult.Success(current.status.ToString());
        }

        // --- Hand over to processing ------------------------------------
        // Default: the status change and the ModelUploaded event commit
        // together (EF Outbox, ADR 0023) and the Processing worker takes it
        // from there. TEMP (MODELS_FINALIZE_WITHOUT_PROCESSOR): finalize in
        // this very request, exactly as 5.2 did.
        return _messaging.FinalizeWithoutProcessor
            ? await _synchronousFinalizer.FinalizeAsync(modelId, ownerId, cancellationToken)
            : await PublishForProcessingAsync(modelId, ownerId, cancellationToken);
    }

    /// <summary>
    /// Claims the model for processing (Uploaded → Processing) and publishes
    /// ModelUploaded in ONE transaction: the bus Outbox stores the event in
    /// the Models database and the dispatcher delivers it after the commit,
    /// so a crash can neither lose the event nor publish one for a model that
    /// never left Pending/Uploaded (ADR 0023 §Outbox).
    /// </summary>
    private async Task<CompleteResult> PublishForProcessingAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken)
    {
        try
        {
            await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

            // A fresh tracked entity (the claim was a raw UPDATE).
            var model = await _context.Models
                .FirstAsync(m => m.id == modelId && m.owner_id == ownerId, cancellationToken);

            var publisher = _services.GetRequiredService<IPublishEndpoint>();
            await publisher.Publish(EventFactory.Uploaded(model, Guid.NewGuid()), cancellationToken);

            model.MoveTo(ModelStatus.Processing);

            // Model row + Outbox rows / outbox state: one transaction.
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            _logger.LogInformation(
                ">>> [COMPLETE] Model {ModelId} (owner {OwnerId}) queued for processing",
                modelId, ownerId);
            return CompleteResult.Success(ModelStatus.Processing.ToString());
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogError(
                ex,
                ">>> [COMPLETE] Queueing model {ModelId} for processing failed; marking the model Failed",
                modelId);
            try
            {
                _context.ChangeTracker.Clear();
                var failed = await _context.Models
                    .FirstAsync(m => m.id == modelId && m.owner_id == ownerId, cancellationToken);
                if (failed.status == ModelStatus.Uploaded)
                {
                    failed.MoveTo(ModelStatus.Failed, "enqueue_failed",
                        "Не удалось поставить модель в очередь обработки. Попробуйте ещё раз.");
                    await _context.SaveChangesAsync(cancellationToken);
                }
            }
            catch (Exception markEx)
            {
                _logger.LogError(markEx, ">>> [COMPLETE] Failed to persist the Failed state of model {ModelId}", modelId);
            }

            return CompleteResult.Internal("Не удалось поставить модель в очередь обработки. Попробуйте ещё раз.");
        }
    }

    /// <summary>
    /// Atomic conditional status UPDATE (the WHERE status = @expected part
    /// is what makes parallel completes safe). Returns the number of
    /// affected rows (0 or 1).
    /// </summary>
    private Task<int> ClaimAsync(
        Guid modelId,
        string ownerId,
        string expectedStatus,
        string newStatus,
        long? sizeBytes,
        string? failureCode,
        string? failureReason,
        CancellationToken cancellationToken)
    {
        var now = DateTime.UtcNow;
        return _context.Database.ExecuteSqlInterpolatedAsync($@"
UPDATE ""Models""
SET status = {newStatus},
    size_bytes = COALESCE({sizeBytes}, size_bytes),
    failure_code = {failureCode},
    failure_reason = {failureReason},
    updated_at = {now}
WHERE id = {modelId}
  AND owner_id = {ownerId}
  AND status = {expectedStatus}");
    }

    /// <summary>
    /// Fails a Pending model (Pending → Failed through the machine) and
    /// deletes its object. The DB write happens first: if it fails, the
    /// model stays Pending and the object is kept, so the client can retry.
    /// </summary>
    private async Task MarkFailedAsync(
        Model model,
        ModelStatus expectedStatus,
        string failureCode,
        string failureReason,
        CancellationToken cancellationToken)
    {
        ModelStatusMachine.ValidateTransition(expectedStatus, ModelStatus.Failed);
        var affected = await ClaimAsync(
            model.id, model.owner_id, expectedStatus.ToString(), ModelStatus.Failed.ToString(),
            sizeBytes: null,
            failureCode: failureCode,
            failureReason: failureReason,
            cancellationToken);

        if (affected == 0)
        {
            // A parallel complete moved the model between the validation
            // and this write; the object belongs to the new state.
            return;
        }

        await _fileStorage.DeleteObjectAsync(model.original_object_key, cancellationToken);

        _logger.LogWarning(
            ">>> [COMPLETE] Model {ModelId} (owner {OwnerId}) failed: {FailureCode}",
            model.id, model.owner_id, failureCode);
    }
}
