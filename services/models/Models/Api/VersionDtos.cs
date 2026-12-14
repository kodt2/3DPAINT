namespace ThreePaint.Models.Api;

/// <summary>One texture version of a model (step 6.5c-1, ADR 0010 §10).</summary>
/// <remarks>
/// No S3 keys are exposed (ADR 0021 §6): every artifact comes as a presigned
/// URL, and <see cref="ModelUrl"/> is null until Processing has rebuilt the
/// version. <see cref="TextureUrl"/> is the painted PNG the user uploaded.
/// </remarks>
public sealed record TextureVersionDto(
    int Version,
    string Status,
    DateTime CreatedAt,
    int? RestoredFromVersion,
    bool IsCurrent,
    string? PreviewUrl,
    string? ModelUrl,
    string? TextureUrl,
    /// <summary>How many materials this version paints (step 6.5c-3).</summary>
    int MaterialCount);

/// <summary>The untouched upload: always downloadable by its owner.</summary>
public sealed record OriginalVersionDto(
    string Name,
    long SizeBytes,
    DateTime CreatedAt,
    string? DownloadUrl);

/// <summary>GET /api/models/{id}/versions.</summary>
public sealed record VersionsResponse(
    OriginalVersionDto Original,
    IReadOnlyList<TextureVersionDto> Versions);

/// <summary>
/// Result of GET /api/models/{id}/download: the bytes are streamed by the API
/// (Content-Disposition), because the SPA authenticates with a bearer token and
/// Minio's SDK cannot sign a response header into a presigned GET. The SPA
/// fetches it with its token and saves the Blob under <see cref="FileName"/>.
/// </summary>
public sealed record DownloadFile(byte[] Content, string ContentType, string FileName);
