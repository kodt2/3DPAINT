using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Minio;
using Minio.DataModel.Args;

using static Microsoft.Extensions.Logging.ILogger;

namespace ThreePaint.Models.Services;

public class FileStorageService : IFileStorageService
{
    private readonly IMinioClient _minioClient;
    private readonly MinioOptions _options;
    private readonly PresignedUploadOptions _presigned;
    private readonly AppDbContext _context;

    private readonly ILogger<FileStorageService> _logger;
    private readonly HttpClient _httpClient;

    // Lazily created client for signing presigned URLs against the public
    // endpoint (TD-3). All data operations keep using the internal client.
    private IMinioClient? _presignClient;

    public FileStorageService(
        IMinioClient minioClient,
        IOptions<MinioOptions> options,
        IOptions<PresignedUploadOptions> presignedUploadOptions,
        AppDbContext appDbContext,
        IHttpClientFactory httpClientFactory,
        ILogger<FileStorageService> logger)
    {
        _minioClient = minioClient;
        _options = options.Value;
        _presigned = presignedUploadOptions.Value;
        _context = appDbContext;
        _logger = logger;
        _httpClient = httpClientFactory.CreateClient("s3");
    }


    public async Task<string> GetFileUrlAsync(string objectPath, CancellationToken cancellationToken = default)
    {
        var expiry = _options.PresignedUrlExpiryMinutes * 60;
        var args = new PresignedGetObjectArgs()
            .WithBucket(_options.BucketName)
            .WithObject(objectPath)
            .WithExpiry(expiry);

        // Sign with the public endpoint so the browser can resolve and hit the URL
        // directly; the Host inside the signature must match what the browser requests.
        return await GetPresignClient().PresignedGetObjectAsync(args);
    }

    public async Task<byte[]?> ReadObjectAsync(
        string objectPath, CancellationToken cancellationToken = default)
    {
        try
        {
            using var buffer = new MemoryStream();
            await _minioClient.GetObjectAsync(
                new GetObjectArgs()
                    .WithBucket(_options.BucketName)
                    .WithObject(objectPath)
                    .WithCallbackStream(stream => stream.CopyTo(buffer)),
                cancellationToken);
            return buffer.ToArray();
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            return null;
        }
    }

    /// <summary>
    /// Deletes everything S3 keeps for a model: the original upload, the
    /// processed GLB (the current <c>processed/model.glb</c> and every
    /// immutable <c>processed/v{N}/model.glb</c>), the previews
    /// (<c>preview/…</c> and <c>preview/v{N}/preview.webp</c>) and every paint
    /// version texture (step 6.5c-2, TD-63: the version keys were added in
    /// 6.5c-1 and the delete path did not know about them, so removing a model
    /// left its rebuilt GLBs and previews orphaned in storage).
    /// Texture rows are removed by the cascade, so their keys are collected
    /// here BEFORE the database delete.
    /// </summary>
    /// <summary>
    /// S3 keys of the baked atlas PNGs stored as jsonb on <see cref="ModelAtlas"/>
    /// (ADR 0027). A malformed document is not an error here: the model is being
    /// deleted and a broken row must not block the delete.
    /// </summary>
    private static IEnumerable<string> AtlasTargetKeys(string? targetsJson)
    {
        if (string.IsNullOrWhiteSpace(targetsJson))
        {
            yield break;
        }

        List<AtlasTextureTarget>? parsed = null;
        try
        {
            parsed = JsonSerializer.Deserialize<List<AtlasTextureTarget>>(
                targetsJson, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        }
        catch (JsonException)
        {
            yield break;
        }

        foreach (var target in parsed ?? [])
        {
            if (!string.IsNullOrWhiteSpace(target.textureKey))
            {
                yield return target.textureKey;
            }
        }
    }

    public async Task DeleteFileAsync(Model model, CancellationToken cancellationToken = default)
    {
        var textureKeys = await _context.ModelTextures
            .Where(t => t.model_id == model.id)
            .Select(t => new { t.object_key, t.glb_key, t.preview_key })
            .ToListAsync(cancellationToken);

        // Step 6.5d-4a (ADR 0027): the temporary unwrap keeps its own GLB and
        // one baked atlas per material; they die with the model.
        var atlases = await _context.ModelAtlases
            .Where(a => a.model_id == model.id)
            .Select(a => new { a.glb_key, a.targets })
            .ToListAsync(cancellationToken);

        var keys = new List<string> { model.original_object_key };
        if (!string.IsNullOrWhiteSpace(model.glb_object_key))
        {
            keys.Add(model.glb_object_key);
        }
        if (!string.IsNullOrWhiteSpace(model.preview_object_key))
        {
            keys.Add(model.preview_object_key);
        }
        foreach (var row in textureKeys)
        {
            keys.Add(row.object_key);
            if (!string.IsNullOrWhiteSpace(row.glb_key))
            {
                keys.Add(row.glb_key);
            }
            if (!string.IsNullOrWhiteSpace(row.preview_key))
            {
                keys.Add(row.preview_key);
            }
        }

        foreach (var atlas in atlases)
        {
            if (!string.IsNullOrWhiteSpace(atlas.glb_key))
            {
                keys.Add(atlas.glb_key);
            }
            foreach (var target in AtlasTargetKeys(atlas.targets))
            {
                keys.Add(target);
            }
        }

        _logger.LogInformation(
            ">>> [S3 DELETE] Model {ModelId}: {Count} object(s) ({Keys})",
            model.id,
            keys.Count,
            string.Join(", ", keys));

        foreach (var key in keys.Distinct(StringComparer.Ordinal))
        {
            await DeleteObjectAsync(key, cancellationToken);
        }
    }

    public async Task<PresignedUpload> CreatePresignedUploadAsync(
        string objectKey,
        string contentType,
        CancellationToken cancellationToken = default)
    {
        var expiryMinutes = _presigned.UrlExpiryMinutes;

        // The presigned flow has no other moment to create the bucket (the v1
        // upload does it in UploadFileAsync). Without this, the first presigned
        // PUT on fresh storage fails with 403: SeaweedFS auto-create requires
        // an Admin key we intentionally do not configure (ADR 0021 §6).
        await EnsureBucketExistsAsync(cancellationToken);

        // SeaweedFS 4.54 stores a presigned PUT as application/octet-stream
        // regardless of the request headers, so the recommended header is
        // informational only (ADR 0021 §7). The URL itself must be public:
        // GetPresignClient signs against the public endpoint (with a warning
        // fallback to the internal one when it is not configured).
        var url = await GetPresignClient().PresignedPutObjectAsync(
            new PresignedPutObjectArgs()
                .WithBucket(_options.BucketName)
                .WithObject(objectKey)
                .WithExpiry(expiryMinutes));

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["Content-Type"] = contentType
        };

        return new PresignedUpload(url, DateTime.UtcNow.AddMinutes(expiryMinutes), headers);
    }

    public async Task<long?> GetObjectSizeAsync(string objectKey, CancellationToken cancellationToken = default)
    {
        try
        {
            var stat = await _minioClient.StatObjectAsync(
                new StatObjectArgs()
                    .WithBucket(_options.BucketName)
                    .WithObject(objectKey),
                cancellationToken);
            return stat.Size;
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            // Not an error of its own: the client has not uploaded yet
            // (complete treats a missing object as retryable, ADR 0021 §4).
            return null;
        }
    }

    public async Task<byte[]> ReadObjectHeadAsync(string objectKey, int count, CancellationToken cancellationToken = default)
    {
        // The Minio SDK's GetObjectAsync is unusable for a partial read:
        // its internal StatObjectAsync receives the 206 Partial Content and
        // throws PartialContentException (verified against SeaweedFS 4.54,
        // ADR 0021 §4). A presigned GET + an unsigned Range header works:
        // Range is not part of the V4 signature. The URL is signed against
        // the internal endpoint because the service (not the browser) makes
        // this request.
        var url = await _minioClient.PresignedGetObjectAsync(
            new PresignedGetObjectArgs()
                .WithBucket(_options.BucketName)
                .WithObject(objectKey)
                .WithExpiry(5));

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Range = new RangeHeaderValue(0, (long)count - 1);
        using var response = await _httpClient.SendAsync(request, cancellationToken);
        if (response.StatusCode == HttpStatusCode.NotFound)
        {
            // The object vanished between the size check and the read —
            // the caller sees a sub-header read and fails the model.
            return Array.Empty<byte>();
        }

        response.EnsureSuccessStatusCode();
        using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
        var buffer = new byte[count];
        var read = 0;
        while (read < count)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(read, count - read), cancellationToken);
            if (n == 0)
            {
                break;
            }

            read += n;
        }

        return buffer.AsSpan(0, read).ToArray();
    }

    public async Task DeleteObjectAsync(string objectKey, CancellationToken cancellationToken = default)
    {
        try
        {
            await _minioClient.RemoveObjectAsync(
                new RemoveObjectArgs()
                    .WithBucket(_options.BucketName)
                    .WithObject(objectKey),
                cancellationToken);
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            // S3 DELETE is a no-op for a missing object; if the storage
            // implementation answers 404 instead, treat it the same way.
        }
    }

    private IMinioClient GetPresignClient()
    {
        if (_presignClient is not null)
        {
            return _presignClient;
        }

        if (string.IsNullOrWhiteSpace(_options.PublicEndpoint))
        {
            _logger.LogWarning(
                "S3 public endpoint is not configured; presigned URLs use the internal endpoint {Endpoint} " +
                "and may be unreachable from the browser (TD-3)",
                _options.Endpoint);
            return _minioClient;
        }

        // The Minio SDK expects "host:port" without a scheme; the configured value
        // is a full URL (that is what the browser opens), so strip the scheme.
        var publicUri = new Uri(_options.PublicEndpoint);
        var endpoint = $"{publicUri.Host}:{publicUri.Port}";
        var client = new MinioClient()
            .WithEndpoint(endpoint)
            .WithCredentials(_options.AccessKey, _options.SecretKey)
            .WithSSL(publicUri.Scheme.Equals(Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            .WithHttpClient(new HttpClient(new HttpClientHandler()) { DefaultRequestVersion = System.Net.HttpVersion.Version11 });

        if (!string.IsNullOrWhiteSpace(_options.Region))
        {
            client = client.WithRegion(_options.Region);
        }

        _presignClient = client.Build();
        return _presignClient;
    }

    private async Task EnsureBucketExistsAsync(CancellationToken cancellationToken)
    {
        _logger.LogInformation(">>> [DEBUG] Checking bucket name: '{Bucket}'", _options.BucketName);
        var exists = await _minioClient.BucketExistsAsync(new BucketExistsArgs().WithBucket(_options.BucketName), cancellationToken);

        if (string.IsNullOrWhiteSpace(_options.BucketName))
        {
            throw new Exception("Имя бакета пустое! Проверьте конфигурацию.");
        }

        if (!exists)
        {
            try
            {
                await _minioClient.MakeBucketAsync(new MakeBucketArgs().WithBucket(_options.BucketName), cancellationToken);
            }
            catch (Exception ex) when (ex.Message.Contains("Bucket already owned by you", StringComparison.Ordinal))
            {
                // A concurrent request created the bucket between the check
                // and the create (fresh stand, parallel first uploads). The
                // bucket exists and is ours — nothing to do.
                _logger.LogInformation("Bucket '{Bucket}' was created concurrently; continuing.", _options.BucketName);
            }
        }
    }
}
