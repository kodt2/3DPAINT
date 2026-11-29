namespace ThreePaint.Models.Options;

/// <summary>
/// Direct-to-S3 (presigned) upload settings (step 5.2, ADR 0021).
///
/// The presigned PUT itself cannot limit the object size on SeaweedFS 4.54
/// (neither POST policies nor a signed Content-Length are enforced —
/// ADR 0021 §3), so the size is enforced at <c>complete</c>: the object is
/// measured and must match the declared size. A Pending model that is never
/// completed keeps its (possibly over-limit) object until the background
/// cleanup removes it (<see cref="PendingExpiryHours"/>).
/// </summary>
public class PresignedUploadOptions
{
    public const string SectionName = "PresignedUpload";

    /// <summary>
    /// Lifetime of a presigned upload URL, in minutes. Short on purpose
    /// (ADR 0021): an unbounded upload URL would outlive the session.
    /// </summary>
    public int UrlExpiryMinutes { get; set; } = 15;

    /// <summary>
    /// Maximum number of Pending (not yet completed) models per owner.
    /// Enforced at creation time (429 on violation); the check is soft —
    /// two parallel creates can both pass (ADR 0021 §7).
    /// </summary>
    public int PendingQuota { get; set; } = 20;

    /// <summary>
    /// A Pending model older than this (by created_at) is removed by the
    /// background cleanup: its object (if present) is deleted, then the DB
    /// record. This is also the backstop for over-limit objects that were
    /// never completed (ADR 0021 §3/§7).
    /// </summary>
    public int PendingExpiryHours { get; set; } = 24;
}
