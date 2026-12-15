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

    /// <summary>
    /// How many materials one paint save may target (step 6.5c-3, ADR 0010
    /// поправка 6.5c-3). Each target is a PNG and another image in the rebuilt
    /// GLB, so an unbounded list would let one save blow up storage and the
    /// worker. <c>MAX_PAINTED_MATERIALS</c>, default 8.
    /// </summary>
    int MaxPaintedMaterials { get; }

    /// <summary>
    /// Upper bound for the combined textures of one version (PNG bytes, worst
    /// case 4 bytes/px). <c>MAX_PAINT_VERSION_BYTES</c>, default 64 MB.
    /// </summary>
    long MaxPaintVersionBytes { get; }

    /// <summary>
    /// Upper bound for the temporary drawing unwrap's atlas of ONE material
    /// (step 6.5d-4a, ADR 0027). Processing picks the smallest power of two
    /// that keeps the original texel density and never exceeds this:
    /// <c>ATLAS_MAX_SIZE</c>, default 2048 (4096 only for a confirmed
    /// premium case, TECH_DEBT).
    /// </summary>
    int MaxAtlasSize { get; }

    /// <summary>
    /// Models above this triangle count cannot be unwrapped in a reasonable
    /// time (the Spider-Man fixture: 195k triangles ≈ 68 s and 327 MB), so the
    /// request is refused with <c>atlas_too_large</c> instead of stalling the
    /// worker: <c>ATLAS_MAX_TRIANGLES</c>, default 300 000.
    /// </summary>
    int MaxAtlasTriangles { get; }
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
        MaxPaintedMaterials = int.TryParse(configuration["MAX_PAINTED_MATERIALS"], out var painted) && painted > 0
            ? painted
            : 8;
        MaxPaintVersionBytes = long.TryParse(configuration["MAX_PAINT_VERSION_BYTES"], out var paintBytes) && paintBytes > 0
            ? paintBytes
            : 64L * 1024 * 1024;
        MaxAtlasSize = int.TryParse(configuration["ATLAS_MAX_SIZE"], out var atlasSize) && atlasSize >= 1024
            ? Math.Min(4096, atlasSize)
            : 2048;
        MaxAtlasTriangles =
            int.TryParse(configuration["ATLAS_MAX_TRIANGLES"], out var atlasTriangles) && atlasTriangles > 0
                ? atlasTriangles
                : 300_000;
    }

    public long MaxUploadBytes { get; }
    public int MaxTextureDimension { get; }
    public int KeepVersions { get; }
    public int MaxConcurrentJobs { get; }
    public TextureOptions Textures { get; }
    public bool CanDownloadProcessed { get; }
    public int MaxPaintedMaterials { get; }
    public long MaxPaintVersionBytes { get; }
    public int MaxAtlasSize { get; }
    public int MaxAtlasTriangles { get; }
}
