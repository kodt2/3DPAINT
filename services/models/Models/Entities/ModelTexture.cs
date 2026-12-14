namespace ThreePaint.Models.Entities;

/// <summary>Status of one saved texture version (ADR 0010 §10).</summary>
public enum TextureStatus
{
    /// <summary>Row created, presigned PUT issued, the object is not confirmed yet.</summary>
    Pending,

    /// <summary>Confirmed upload (or a restore) that is the current paint of the model.</summary>
    Applied,

    /// <summary>A newer version replaced it; kept for history/rollback.</summary>
    Superseded,

    /// <summary>The rebuild failed; the row is kept so the user sees the reason.</summary>
    Failed,
}

/// <summary>
/// One version of a painted texture (step 6.5a, ADR 0010).
///
/// The original texture of the uploaded GLB is NEVER touched: every save is a
/// new row with its own object under
/// <c>{ownerId}/{modelId}/textures/v{Version}/m{MaterialIndex}.png</c>
/// (step 6.5c-3: one row per painted material). The current paint of a model is
/// the set of rows of the highest version with
/// <see cref="TextureStatus.Applied"/>.
///
/// Versions are immutable: "rollback" (ADR 0010 §10) creates a NEW version that
/// restores an older object and records <see cref="restored_from_version"/>.
/// </summary>
public class ModelTexture
{
    public Guid id { get; set; }
    public Guid model_id { get; set; }

    /// <summary>Monotonic per (model, kind); unique.</summary>
    public int version { get; set; }

    /// <summary>
    /// Index in the GLB's <c>materials</c> array (step 6.5c-3). One version may
    /// paint several materials, so a row is (version, materialIndex) and the
    /// unique key is the triple (model, version, material_index).
    /// </summary>
    public int material_index { get; set; }

    /// <summary>Layer kind; only <c>baseColor</c> exists in slice 1.</summary>
    public string kind { get; set; } = "baseColor";

    public TextureStatus status { get; set; } = TextureStatus.Pending;

    /// <summary>S3 key of the saved PNG (immutable once written).</summary>
    public string object_key { get; set; } = string.Empty;

    /// <summary>
    /// S3 key of the rebuilt GLB of THIS version (step 6.5c, ADR 0010 §10:
    /// <c>processed/v{N}/model.glb</c>), written when Processing reports the
    /// rebuild. Null while the version is Pending or the rebuild failed.
    /// </summary>
    public string? glb_key { get; set; }

    /// <summary>S3 key of the preview rendered from this version.</summary>
    public string? preview_key { get; set; }

    /// <summary>Declared size at creation, verified against S3 at complete.</summary>
    public long size_bytes { get; set; }

    public int width { get; set; }
    public int height { get; set; }

    /// <summary>Veraion this row restores (rollback), null for a normal paint.</summary>
    public int? restored_from_version { get; set; }

    /// <summary>True for versions the owner pinned (never pruned).</summary>
    public bool pinned { get; set; }

    public DateTime created_at { get; set; } = DateTime.UtcNow;
    public DateTime updated_at { get; set; } = DateTime.UtcNow;
}
