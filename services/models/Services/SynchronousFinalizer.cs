using ThreePaint.Models.Domain;
using Microsoft.EntityFrameworkCore;

namespace ThreePaint.Models.Services;

/// <summary>
/// TEMP (step 6.1, ADR 0021 §5): there is no processing pipeline in the
/// finalize-without-processor mode, so the just-uploaded model is finalized in
/// the same request — Uploaded → Processing → Ready with the placeholder
/// preview, exactly the mechanism the v1 multipart upload uses. A crash
/// between the claim and the Ready write leaves the model in Uploaded/
/// Processing; such states answer complete with an idempotent 200 (ADR 0021
/// §5). Removed in 6.3 together with MODELS_FINALIZE_WITHOUT_PROCESSOR.
/// </summary>
public class SynchronousFinalizer : ISynchronousFinalizer
{
    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorage;
    private readonly ILogger<SynchronousFinalizer> _logger;

    public SynchronousFinalizer(
        AppDbContext context,
        IFileStorageService fileStorage,
        ILogger<SynchronousFinalizer> logger)
    {
        _context = context;
        _fileStorage = fileStorage;
        _logger = logger;
    }

    public async Task<CompleteResult> FinalizeAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default)
    {
        // A fresh tracked entity (the claim was a raw UPDATE — an earlier
        // AsNoTracking read would be stale).
        var model = await _context.Models
            .FirstAsync(m => m.id == modelId && m.owner_id == ownerId, cancellationToken);

        try
        {
            model.MoveTo(ModelStatus.Processing);
            await _context.SaveChangesAsync(cancellationToken);

            var previewKey = await _fileStorage.CreatePreviewForModelAsync(model, cancellationToken);
            model.preview_object_key = previewKey;
            model.glb_object_key = model.original_object_key;
            model.MoveTo(ModelStatus.Ready);
            await _context.SaveChangesAsync(cancellationToken);

            _logger.LogInformation(
                ">>> [COMPLETE] Model {ModelId} (owner {OwnerId}) finalized to Ready synchronously, actual size {SizeBytes}",
                modelId, ownerId, model.size_bytes);
            return CompleteResult.Success(ModelStatus.Ready.ToString());
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            // Finalization must not leave the model claimed-but-undone
            // silently: mark it Failed (Processing → Failed is a machine
            // transition) and surface a 500. The DB write of the failure
            // state is best-effort — if it fails too, the error below is
            // still returned and the row stays in its current state.
            _logger.LogError(
                ex,
                ">>> [COMPLETE] Synchronous finalization of model {ModelId} failed; marking the model Failed",
                modelId);
            try
            {
                model.MoveTo(ModelStatus.Failed, "finalize_failed",
                    "Не удалось завершить загрузку модели. Попробуйте ещё раз.");
                await _context.SaveChangesAsync(cancellationToken);
            }
            catch (Exception markEx)
            {
                _logger.LogError(markEx, ">>> [COMPLETE] Failed to persist the Failed state of model {ModelId}", modelId);
            }

            return CompleteResult.Internal("Не удалось завершить загрузку модели. Попробуйте ещё раз.");
        }
    }
}
