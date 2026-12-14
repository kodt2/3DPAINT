namespace ThreePaint.Models.Api;

/// <summary>
/// One saved texture version (ADR 0010 §13). No S3 keys are exposed — the
/// client gets a presigned download URL or nothing (ADR 0021 §6).
/// </summary>
public sealed record TextureDto(
    Guid Id,
    int Version,
    int MaterialIndex,
    string Kind,
    string Status,
    int Width,
    int Height,
    long SizeBytes,
    int? RestoredFromVersion,
    bool Pinned,
    DateTime CreatedAt,
    string? DownloadUrl);

/// <summary>One painted material of a save (step 6.5c-3).</summary>
public sealed record TextureTargetRequest(int MaterialIndex, int Width, int Height);

/// <summary>
/// Starts a paint save (ADR 0010 §10): the rows are created Pending and the
/// client PUTs one PNG per target material straight to storage.
/// </summary>
public sealed record CreateTextureRequest(int BaseVersion, IReadOnlyList<TextureTargetRequest> Targets);

/// <summary>Presigned PUT for one material: where to upload its PNG.</summary>
public sealed record TextureUploadDto(
    Guid Id,
    int MaterialIndex,
    string UploadUrl,
    DateTime ExpiresAt,
    IReadOnlyDictionary<string, string> Headers);

/// <summary>The version the client is about to create + one upload per target.</summary>
public sealed record CreateTextureResponse(
    int Version,
    IReadOnlyList<TextureUploadDto> Uploads);

/// <summary>Result of a paint save: the storage is done, the rebuild is queued.</summary>
public sealed record CompleteTextureResponse(int Version, string Status, string ModelStatus);
