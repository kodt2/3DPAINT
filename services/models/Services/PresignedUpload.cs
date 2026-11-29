namespace ThreePaint.Models.Services;

/// <summary>
/// A presigned upload grant (step 5.2, ADR 0021): the PUT URL signed
/// against the public S3 endpoint, its expiry and the headers the client
/// should send with the PUT (informational on SeaweedFS — ADR 0021 §7).
/// </summary>
public sealed record PresignedUpload(
    string Url,
    DateTime ExpiresAt,
    IReadOnlyDictionary<string, string> Headers);
