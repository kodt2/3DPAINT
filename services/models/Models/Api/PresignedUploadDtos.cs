namespace ThreePaint.Models.Api;

/// <summary>
/// POST /api/models — start a direct-to-S3 upload (step 5.2, ADR 0021).
/// All fields are declared by the client; the object key is built
/// server-side ({ownerId}/{modelId}/original/{sanitizedName}) and never
/// exposed. <c>sizeBytes</c> is the declared size — at complete the object
/// is measured and must match it exactly.
/// </summary>
public sealed record CreateModelRequest(
    string? Name,
    string? FileName,
    long? SizeBytes,
    string? ContentType);

/// <summary>
/// POST /api/models response. <c>UploadUrl</c> is a presigned PUT signed
/// against the public S3 endpoint (the browser uploads directly, no
/// Gateway/Models in the data path). <c>Headers</c> lists the headers the
/// client should send with the PUT (informational on SeaweedFS — it stores
/// the object as application/octet-stream regardless, ADR 0021 §7).
/// No S3 object keys or internal endpoints in the payload.
/// </summary>
public sealed record CreateModelResponse(
    Guid Id,
    string UploadUrl,
    IReadOnlyDictionary<string, string> Headers,
    DateTime ExpiresAt);

/// <summary>
/// POST /api/models/{id}/complete response (the 200 case: success or an
/// idempotent re-call while the model is already Uploaded/Processing/Ready).
/// </summary>
public sealed record CompleteModelResponse(Guid Id, string Status);
