namespace ThreePaint.Models.Api;

/// <summary>
/// One saved texture version (ADR 0010 §13). No S3 keys are exposed — the
/// client gets a presigned download URL or nothing (ADR 0021 §6).
/// </summary>
public sealed record TextureDto(
    Guid Id,
    int Version,
    string Kind,
    string Status,
    int Width,
    int Height,
    long SizeBytes,
    int? RestoredFromVersion,
    bool Pinned,
    DateTime CreatedAt,
    string? DownloadUrl);

/// <summary>
/// Starts a paint save (ADR 0010 §10): the row is created Pending and the
/// client PUTs the PNG straight to storage.
/// </summary>
public sealed record CreateTextureRequest(int BaseVersion, int Width, int Height);

/// <summary>Presigned PUT + the version the client is about to create.</summary>
public sealed record CreateTextureResponse(
    Guid Id,
    int Version,
    string UploadUrl,
    DateTime ExpiresAt,
    IReadOnlyDictionary<string, string> Headers);

/// <summary>Result of a paint save: the storage is done, the rebuild is queued.</summary>
public sealed record CompleteTextureResponse(int Version, string Status, string ModelStatus);
