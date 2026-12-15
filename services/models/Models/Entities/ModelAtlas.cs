namespace ThreePaint.Models.Entities;

/// <summary>Status of the temporary drawing unwrap of one model (ADR 0027).</summary>
public enum AtlasStatus
{
    /// <summary>Requested; Processing is building the unwrap (may take a minute).</summary>
    Pending,

    /// <summary>The atlas GLB and the baked atlases exist; painting may use them.</summary>
    Ready,

    /// <summary>The unwrap failed; the reason is stored so the UI can explain it.</summary>
    Failed,
}

/// <summary>One material's baked atlas (mirrors the contract's <c>atlasTarget</c>).</summary>
public sealed record AtlasTextureTarget(
    int materialIndex,
    string textureKey,
    int width,
    int height,
    long sizeBytes);

/// <summary>Numbers Processing reports with the atlas (ADR 0027 §2.3).</summary>
public sealed record AtlasMetricsData(
    int chartCount,
    double fillRatio,
    int triangleCount,
    double bakeMs,
    double totalMs);

/// <summary>
/// The temporary drawing unwrap of a model (step 6.5d-4a, ADR 0027).
///
/// <para>
/// Why it is an entity and not a transient artifact: the unwrap is built ONCE
/// per (model, <see cref="atlas_version"/>) and every later paint version
/// references the SAME atlas. If the UVs changed between versions N and N+1,
/// rollback, undo and "before/after" comparisons would silently paint different
/// texels.
/// </para>
/// <para>
/// The original model and its texture are never touched: the atlas GLB and the
/// baked PNGs live under their own keys, and «Исходная» keeps the uploaded file.
/// </para>
/// </summary>
public class ModelAtlas
{
    public Guid id { get; set; }
    public Guid model_id { get; set; }

    /// <summary>Algorithm version of the unwrap/bake; an atlas is immutable per version.</summary>
    public int atlas_version { get; set; }

    public AtlasStatus status { get; set; } = AtlasStatus.Pending;

    /// <summary>S3 key of the atlas GLB (new UVs in TEXCOORD_0), null while Pending.</summary>
    public string? glb_key { get; set; }

    /// <summary>Per-material PNGs (jsonb) — read by the paint session to build canvases.</summary>
    public string? targets { get; set; }

    /// <summary>Metrics reported by Processing (jsonb).</summary>
    public string? metrics { get; set; }

    public string? failure_code { get; set; }
    public string? failure_reason { get; set; }

    public DateTime created_at { get; set; } = DateTime.UtcNow;
    public DateTime updated_at { get; set; } = DateTime.UtcNow;
}
