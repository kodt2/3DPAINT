namespace ThreePaint.Models.Options;

/// <summary>
/// Upload limits and the accepted extensions. Single source of truth: the
/// compose variables (ADR 0015) — the file size limit is validated in the
/// presigned create (POST /api/models, ADR 0021), and both the create
/// validation and the public /api/config read the same extension list from
/// here, so the SPA and the server can never disagree.
/// </summary>
public class UploadOptions
{
    /// <summary>
    /// Default limit when MAX_UPLOAD_BYTES is not set (100 MiB — the same
    /// default the Gateway uses).
    /// </summary>
    public const long DefaultMaxBytes = 100L * 1024L * 1024L;

    /// <summary>
    /// Body-level limit for the API surface (1 MiB). Since 5.5 the file
    /// bytes no longer cross the service (direct browser-to-S3 PUT, ADR 0021),
    /// so the API requests are small JSON and the body guard is a fixed
    /// constant, the same value the Gateway uses. The file size limit
    /// (MAX_UPLOAD_BYTES) is an app-level check on sizeBytes, not a body limit.
    /// </summary>
    public const long ApiBodyLimitBytes = 1L * 1024L * 1024L;

    /// <summary>
    /// Default accepted extensions when ALLOWED_UPLOAD_EXTENSIONS is not set.
    /// GLB only (the SPA viewer is GLB-only, ADR 0015).
    /// </summary>
    public const string DefaultAllowedExtensions = ".glb";

    /// <summary>
    /// Maximum size of an uploaded file, in bytes.
    /// </summary>
    public long MaxBytes { get; set; } = DefaultMaxBytes;

    /// <summary>
    /// Accepted upload extensions (with a leading dot, e.g. ".glb"). Used by
    /// both the server-side validation and the public /api/config, so the SPA
    /// and the server enforce the same list (single source of truth).
    /// </summary>
    public IReadOnlyList<string> AllowedExtensions { get; set; } =
        DefaultAllowedExtensions.Split(',');
}
