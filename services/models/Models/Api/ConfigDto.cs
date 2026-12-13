namespace ThreePaint.Models.Api;

/// <summary>
/// Client configuration for the SPA (GET /api/config, step 3c.4). Lets the
/// SPA validate uploads on the client side with the same limit the server
/// enforces (MAX_UPLOAD_BYTES, ADR 0015).
/// </summary>
public class ConfigDto
{
    /// <summary>Maximum upload size in bytes (shared with the Gateway).</summary>
    public long MaxUploadBytes { get; init; }

    /// <summary>
    /// File extensions the SPA upload accepts (the SPA is GLB-only).
    /// </summary>
    public string[] AllowedUploadExtensions { get; init; } = Array.Empty<string>();

    /// <summary>
    /// Whether the SPA may offer "скачать обработанную модель" (step 6.5c-1).
    /// The server enforces the same value on the download endpoint, so a stale
    /// SPA cannot bypass it.
    /// </summary>
    public bool CanDownloadProcessed { get; init; }

    /// <summary>
    /// Server-side Processing timeout in seconds (derived from
    /// <c>PROCESSING_TIMEOUT_MINUTES</c>, default 1800 s = 30 min, TD-46).
    /// Shared via /api/config so the SPA upload queue does not hardcode its own
    /// out-of-sync timeout.
    /// </summary>
    public int ProcessingTimeoutSeconds { get; init; }
}
