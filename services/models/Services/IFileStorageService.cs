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
}
