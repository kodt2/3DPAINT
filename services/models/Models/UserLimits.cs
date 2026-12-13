using Microsoft.Extensions.Options;
using ThreePaint.Models.Options;

namespace ThreePaint.Models;

/// <summary>
/// The per-user limits the services enforce (ADR 0025 §18.8, ADR 0010 §18).
///
/// Today there is exactly one tariff, read from configuration, so this
/// interface exists purely as the seam: a later step can resolve a per-user
/// tariff (from the database or a token claim) without touching the endpoints
/// or the services — they only ever ask <see cref="UserLimits"/>.
/// </summary>
public interface IUserLimits
{
    long MaxUploadBytes { get; }
    int MaxTextureDimension { get; }
    int KeepVersions { get; }
    int MaxConcurrentJobs { get; }
    TextureOptions Textures { get; }

    /// <summary>
    /// May this user download the PROCESSED model (the rebuilt GLB with the
    /// paint baked in) and its derived artifacts? Step 6.5c-1, ADR 0010 §10:
    /// one server-side check for every processed download; the original upload
    /// is always available to its owner. Default true (no tariffs yet —
    /// premium gating is a recorded future task, TECH_DEBT TD-61).
    /// </summary>
    bool CanDownloadProcessed { get; }
}

/// <summary>Single-tariff implementation backed by <see cref="TextureOptions"/>.</summary>
public sealed class DefaultUserLimits : IUserLimits
{
    public DefaultUserLimits(IOptions<TextureOptions> textures, IConfiguration configuration)
    {
        Textures = textures.Value;
        // The upload cap is shared with the model upload path
        // (MAX_UPLOAD_BYTES) so one setting governs "how big may a user file be".
        MaxUploadBytes = long.TryParse(configuration["MAX_UPLOAD_BYTES"], out var max) && max > 0
            ? max
            : Textures.MaxUploadBytes;
        MaxTextureDimension = Textures.MaxDimension;
        KeepVersions = Textures.KeepVersions;
        MaxConcurrentJobs = int.TryParse(configuration["MAX_SEGMENTATION_JOBS"], out var jobs) && jobs > 0
            ? jobs
            : 2;
        // Default true; the env var exists so a deployment can turn premium
        // gating on without a code change (tariffs themselves are future work).
        CanDownloadProcessed = !bool.TryParse(configuration["USERS_CAN_DOWNLOAD_PROCESSED"], out var can) || can;
    }

    public long MaxUploadBytes { get; }
    public int MaxTextureDimension { get; }
    public int KeepVersions { get; }
    public int MaxConcurrentJobs { get; }
    public TextureOptions Textures { get; }
    public bool CanDownloadProcessed { get; }
}
