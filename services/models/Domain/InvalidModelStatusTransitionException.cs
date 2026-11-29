namespace ThreePaint.Models.Domain;

/// <summary>
/// Thrown when a model status transition is not allowed by
/// <see cref="ModelStatusMachine"/> (ARCHITECTURE.md §5: an invalid
/// transition is rejected and must be logged by the caller).
/// </summary>
public sealed class InvalidModelStatusTransitionException : InvalidOperationException
{
    public ModelStatus From { get; }
    public ModelStatus To { get; }

    public InvalidModelStatusTransitionException(ModelStatus from, ModelStatus to)
        : base($"Model status transition {from} -> {to} is not allowed.")
    {
        From = from;
        To = to;
    }
}
