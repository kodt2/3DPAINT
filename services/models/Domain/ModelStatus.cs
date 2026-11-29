namespace ThreePaint.Models.Domain;

/// <summary>
/// The lifecycle states of a model (ARCHITECTURE.md §4.2 and §5). Stored as
/// a string in the database (readable in SQL); the
/// <see cref="ModelStatusMachine"/> is the single source of truth for which
/// transitions are allowed.
/// </summary>
public enum ModelStatus
{
    /// <summary>
    /// The record exists, the file bytes are still expected (presigned
    /// upload flow, step 5.2).
    /// </summary>
    Pending,

    /// <summary>
    /// The original file is in storage and waits for processing.
    /// </summary>
    Uploaded,

    /// <summary>
    /// The processing worker is working on the file.
    /// </summary>
    Processing,

    /// <summary>
    /// The model is finished and viewable (v1: the uploaded GLB is final).
    /// </summary>
    Ready,

    /// <summary>
    /// The upload or processing failed. A retry is possible
    /// (Failed → Uploaded, ARCHITECTURE.md §5).
    /// </summary>
    Failed,
}
