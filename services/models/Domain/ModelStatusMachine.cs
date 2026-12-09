namespace ThreePaint.Models.Domain;

/// <summary>
/// The single source of truth for model status transitions
/// (ARCHITECTURE.md §5). Only the Models service performs transitions; an
/// invalid one throws <see cref="InvalidModelStatusTransitionException"/>.
/// <see cref="ModelStatus.Ready"/> is terminal (v1 has no reprocessing of
/// finished models), and the retry path is <c>Failed → Uploaded</c>.
/// </summary>
public static class ModelStatusMachine
{
    /// <summary>
    /// The allowed transitions — the state diagram of ARCHITECTURE.md §5
    /// (creation itself, <c>[*] → Pending</c>, is not a transition and is
    /// handled where the record is created).
    /// </summary>
    public static readonly IReadOnlyList<(ModelStatus From, ModelStatus To)> AllowedTransitions =
    [
        (ModelStatus.Pending, ModelStatus.Uploaded),    // POST /api/models/{id}/complete
        (ModelStatus.Pending, ModelStatus.Failed),      // the upload deadline expired
        (ModelStatus.Uploaded, ModelStatus.Processing), // the Processing worker took ModelUploaded
        (ModelStatus.Uploaded, ModelStatus.Failed),     // queueing for processing failed (6.1)
        (ModelStatus.Processing, ModelStatus.Ready),    // ModelProcessed
        (ModelStatus.Processing, ModelStatus.Failed),   // ModelProcessingFailed
        (ModelStatus.Failed, ModelStatus.Uploaded),     // retry
        (ModelStatus.Processing, ModelStatus.Uploaded), // retry of a stuck Processing (6.1, ADR 0023)
    ];

    public static bool IsAllowed(ModelStatus from, ModelStatus to) =>
        AllowedTransitions.Contains((from, to));

    public static void ValidateTransition(ModelStatus from, ModelStatus to)
    {
        if (!IsAllowed(from, to))
        {
            throw new InvalidModelStatusTransitionException(from, to);
        }
    }
}
