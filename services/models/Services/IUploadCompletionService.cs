namespace ThreePaint.Models.Services;

/// <summary>
/// Completes a presigned upload for a model (step 5.2, ADR 0021).
/// See <see cref="UploadCompletionService"/> for the flow and guarantees.
/// </summary>
public interface IUploadCompletionService
{
    Task<CompleteResult> CompleteAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default);
}
