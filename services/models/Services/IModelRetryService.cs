namespace ThreePaint.Models.Services;

/// <summary>
/// Retries a Failed model or a stuck Processing one (step 6.1).
/// See <see cref="ModelRetryService"/> for the rules and guarantees.
/// </summary>
public interface IModelRetryService
{
    Task<RetryResult> RetryAsync(
        Guid modelId,
        string ownerId,
        CancellationToken cancellationToken = default);
}
