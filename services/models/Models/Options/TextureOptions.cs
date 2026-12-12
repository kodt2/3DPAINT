namespace ThreePaint.Models.Options;

/// <summary>
/// Paint slice 1 limits (step 6.5a, ADR 0010 §7/§11). Values come from
/// configuration; <see cref="UserLimits"/> is the single place the service
/// reads them from, so a per-user tariff can be plugged in later without
/// touching the endpoints.
/// </summary>
public class TextureOptions
{
    public const string SectionName = "Textures";

    /// <summary>Hard cap for one uploaded PNG (ADR 0010 §7).</summary>
    public long MaxUploadBytes { get; set; } = 16 * 1024 * 1024;

    /// <summary>
    /// Largest accepted texture edge. 4096 is intentionally NOT allowed in
    /// slice 1 (ADR 0010 §7 requires an explicit user confirmation + a memory
    /// warning for it): larger uploads are refused with
    /// <c>texture_dimension_exceeded</c>.
    /// </summary>
    public int MaxDimension { get; set; } = 2048;

    /// <summary>How many past versions are kept besides the current one.</summary>
    public int KeepVersions { get; set; } = 20;

    /// <summary>Pending uploads older than this are swept (object + row).</summary>
    public int PendingExpiryMinutes { get; set; } = 60;
}
