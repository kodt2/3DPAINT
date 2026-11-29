using ThreePaint.Models.Entities;

namespace ThreePaint.Models.Services;

public interface IFileStorageService
{
    Task<Model> UploadFileAsync(string userId, IFormFile file, CancellationToken cancellationToken = default);
    Task<IReadOnlyList<Model>> GetUserFilesAsync(string userId, CancellationToken cancellationToken = default);
    Task<string> GetFileUrlAsync(string objectPath, CancellationToken cancellationToken = default);

    /// <summary>
    /// Deletes the model's S3 objects (original plus preview, when
    /// present). S3 DELETE is a no-op for a missing object, so the call is
    /// safe to retry (used by the idempotent DELETE /api/models/{id},
    /// step 3c.2).
    /// </summary>
    Task DeleteFileAsync(Model model, CancellationToken cancellationToken = default);

    /// <summary>
    /// Presigned PUT for a direct browser-to-S3 upload (step 5.2,
    /// ADR 0021). The URL is signed against the public endpoint and must
    /// not leak internal hosts; the client sends <paramref name="contentType"/>
    /// as a header (SeaweedFS stores octet-stream regardless — ADR 0021 §7).
    /// </summary>
    Task<PresignedUpload> CreatePresignedUploadAsync(string objectKey, string contentType, CancellationToken cancellationToken = default);

    /// <summary>
    /// Actual size of the object (S3 HEAD). null = the object does not
    /// exist (the client has not uploaded it yet — retryable, ADR 0021 §4).
    /// </summary>
    Task<long?> GetObjectSizeAsync(string objectKey, CancellationToken cancellationToken = default);

    /// <summary>
    /// First <paramref name="count"/> bytes of the object (GLB header
    /// validation at complete, ADR 0021 §4). Presigned GET + unsigned Range
    /// header — the Minio SDK GetObjectAsync is unusable here (its internal
    /// stat receives the 206 and throws). A shorter read means a smaller
    /// object.
    /// </summary>
    Task<byte[]> ReadObjectHeadAsync(string objectKey, int count, CancellationToken cancellationToken = default);

    /// <summary>
    /// Creates the model's preview object (placeholder SVG — the same
    /// mechanism as the v1 upload; TEMP until Phase 6, ADR 0021 §5) and
    /// returns its key.
    /// </summary>
    Task<string> CreatePreviewForModelAsync(Model model, CancellationToken cancellationToken = default);

    /// <summary>
    /// Deletes a single object. S3 DELETE is a no-op for a missing object,
    /// so the call is idempotent.
    /// </summary>
    Task DeleteObjectAsync(string objectKey, CancellationToken cancellationToken = default);
}
