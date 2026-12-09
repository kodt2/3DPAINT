namespace ThreePaint.Models.Services;

/// <summary>
/// TEMP (step 6.1, removed in 6.3): the pre-6.1 synchronous finalization
/// (Uploaded → Processing → Ready with the placeholder preview) kept behind
/// <c>MODELS_FINALIZE_WITHOUT_PROCESSOR=true</c> so stands without the
/// Processing worker (the Models integration tests) keep the old behaviour
/// while the asynchronous pipeline replaces it.
/// </summary>
public interface ISynchronousFinalizer
{
    Task<CompleteResult> FinalizeAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default);
}
