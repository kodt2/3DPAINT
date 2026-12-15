namespace ThreePaint.Models.Api;

/// <summary>
/// One material of the temporary drawing unwrap (step 6.5d-4a, ADR 0027).
/// No S3 keys are exposed (ADR 0021 §6); the paint session gets its URLs from
/// the dedicated endpoints of the next step.
/// </summary>
public sealed record AtlasTargetDto(int MaterialIndex, int Width, int Height, long SizeBytes);

/// <summary>Numbers Processing reported for the unwrap (ADR 0027 §2.3).</summary>
public sealed record AtlasMetricsDto(
    int ChartCount,
    double FillRatio,
    int TriangleCount,
    double BakeMs,
    double TotalMs);

/// <summary>
/// GET/POST /api/models/{id}/atlas (step 6.5d-4a, ADR 0027).
/// <see cref="Status"/> is <c>Pending</c> | <c>Ready</c> | <c>Failed</c>; the SPA
/// polls while Pending and explains <see cref="FailureCode"/> when Failed.
/// </summary>
public sealed record AtlasDto(
    Guid Id,
    int AtlasVersion,
    string Status,
    DateTime CreatedAt,
    DateTime UpdatedAt,
    IReadOnlyList<AtlasTargetDto> Targets,
    AtlasMetricsDto? Metrics,
    string? FailureCode,
    string? FailureReason);
