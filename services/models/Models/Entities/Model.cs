using ThreePaint.Models.Domain;

namespace ThreePaint.Models.Entities;

/// <summary>
/// A user's 3D model (ARCHITECTURE.md §4.2). The table was adapted in place
/// from the legacy <c>UserFiles</c> (step 5.1 migration): existing rows are
/// finished v1 GLB uploads and carry <see cref="ModelStatus.Ready"/>.
///
/// <c>owner_id</c> is the owner as a string (step 4.3a): for the RS256
/// tokens of the Auth service it is the <c>sub</c> claim (the Auth user id).
/// There is no FK to any users table — Auth users do not exist in the
/// Models database (ADR 0018).
///
/// Status changes go through <see cref="MoveTo"/> only, so the
/// <see cref="ModelStatusMachine"/> stays the single enforcement point
/// (ARCHITECTURE.md §5).
/// </summary>
public class Model
{
    public Guid id { get; set; }
    public string owner_id { get; set; } = string.Empty;

    /// <summary>The display name shown in the library.</summary>
    public string name { get; set; } = string.Empty;
    public string? description { get; set; }

    public ModelStatus status { get; set; } = ModelStatus.Pending;

    /// <summary>S3 object key of the uploaded original file.</summary>
    public string original_object_key { get; set; } = string.Empty;

    /// <summary>
    /// S3 object key of the GLB the viewer loads. Equals
    /// <see cref="original_object_key"/> in v1 (GLB-only uploads); a
    /// processed result may differ later.
    /// </summary>
    public string? glb_object_key { get; set; }

    /// <summary>S3 object key of the preview image (the legacy thumbnail).</summary>
    public string? preview_object_key { get; set; }

    /// <summary>
    /// The file name as uploaded (the legacy per-owner uniquified name,
    /// e.g. "cat (1).glb"). In v1 <see cref="name"/> equals it.
    /// </summary>
    public string original_file_name { get; set; } = string.Empty;
    public string content_type { get; set; } = "application/octet-stream";
    public long size_bytes { get; set; }

    // Geometry metadata, filled by the processing step (Phase 6); jsonb is
    // a JSON document string (min/max corner or null).
    public int? vertex_count { get; set; }
    public int? face_count { get; set; }
    public string? bounding_box { get; set; }
    public bool? has_uv { get; set; }

    // UV analysis (step 6.5c-3, ADR 0010 поправка 6.5c-3): tiling and
    // overlapping unwraps are properties of the model, so the UI warns that a
    // stroke may appear in several places. Null until analysed.
    public double? uv_out_of_range { get; set; }
    public double? uv_overlap_ratio { get; set; }
    public bool? uv_tiled { get; set; }
    public bool? uv_overlap { get; set; }

    /// <summary>"none" | "symmetric" | "strong" (thresholds live in Processing).</summary>
    public string? uv_overlap_level { get; set; }

    /// <summary>Set when <see cref="status"/> is Failed; cleared on retry.</summary>
    public string? failure_code { get; set; }
    public string? failure_reason { get; set; }

    public DateTime created_at { get; set; }
    public DateTime updated_at { get; set; }

    /// <summary>
    /// The only way to change <see cref="status"/> (ARCHITECTURE.md §5).
    /// An invalid transition throws
    /// <see cref="InvalidModelStatusTransitionException"/>; moving to
    /// <see cref="ModelStatus.Failed"/> requires a <paramref name="failureReason"/>
    /// and leaving it clears the failure fields (the retry succeeded).
    /// </summary>
    public void MoveTo(
        ModelStatus next,
        string? failureCode = null,
        string? failureReason = null)
    {
        ModelStatusMachine.ValidateTransition(status, next);

        if (next == ModelStatus.Failed && string.IsNullOrWhiteSpace(failureReason))
        {
            throw new ArgumentException(
                "A failure reason is required when moving a model to Failed.",
                nameof(failureReason));
        }

        status = next;
        updated_at = DateTime.UtcNow;

        if (next == ModelStatus.Failed)
        {
            failure_code = failureCode;
            failure_reason = failureReason;
        }
        else
        {
            failure_code = null;
            failure_reason = null;
        }
    }
}
