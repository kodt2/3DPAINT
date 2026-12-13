using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Minio.DataModel.Args;
using Xunit;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Workers;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Presigned upload flow (step 5.2, ADR 0021): POST /api/models returns a
/// presigned PUT URL against the configured public S3 endpoint; the client
/// uploads directly to storage; POST /api/models/{id}/complete validates
/// the object (existence, size, GLB header), finalizes it to Ready (TEMP
/// until Phase 6) and closes the TD-32 size gap (size_bytes := actual).
///
/// The raw PUT/HEAD requests go to the test stand's storage directly, the
/// way a browser would (the browser cannot call the service for uploads).
/// </summary>
public sealed class PresignedUploadTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly HttpClient _http = new();
    private readonly IMinioClient _s3;

    public PresignedUploadTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _factory = new ModelsAppFactory(_jwks.Url);
        _s3 = new MinioClient()
            .WithEndpoint(ModelsAppFactory.StorageEndpoint)
            .WithCredentials("app", "app")
            .Build();
    }

    public async Task InitializeAsync()
    {
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
        _http.Dispose();
    }

    private (string Sub, string Token) Owner(string login = "presigned")
    {
        var sub = Guid.NewGuid().ToString("D");
        return (sub, TestTokens.MakeRs256(_key, Kid, sub: sub, login: login));
    }

    /// <summary>POST /api/models; asserts 201 and returns (id, uploadUrl, body).</summary>
    private async Task<(string Id, string UploadUrl, JsonElement Body)> CreateModelAsync(
        string token, string fileName = "model.glb", long sizeBytes = 12,
        string? name = null, string? contentType = "model/gltf-binary")
    {
        var body = new Dictionary<string, object?>
        {
            ["name"] = name ?? fileName,
            ["fileName"] = fileName,
            ["sizeBytes"] = sizeBytes,
            ["contentType"] = contentType,
        };

        var response = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: body, jwtToken: token);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var json = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement.Clone();
        return (root.GetProperty("id").GetString()!,
                root.GetProperty("uploadUrl").GetString()!,
                root);
    }

    /// <summary>
    /// complete() + the test processor (step 6.3): complete only QUEUES the
    /// model, so the stand's TestProcessor applies what the real worker does
    /// (artifacts + statistics + Ready) before the assertions run.
    /// </summary>
    private async Task<HttpResponseMessage> CompleteAsync(string token, string id)
    {
        var response = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: token);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainAsync();
        return response;
    }

    private async Task<JsonElement> GetDetailAsync(string token, string id)
    {
        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{id}",
            jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var json = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private async Task DeleteModelAsync(string token, string id)
    {
        var response = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{id}",
            jwtToken: token);
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
    }

    /// <summary>Raw (unsigned, direct) PUT of the bytes to the presigned URL.</summary>
    private async Task<HttpStatusCode> PutToS3Async(string presignedUrl, byte[] bytes)
    {
        using var content = new ByteArrayContent(bytes);
        content.Headers.TryAddWithoutValidation("Content-Type", "model/gltf-binary");
        using var request = new HttpRequestMessage(HttpMethod.Put, presignedUrl)
        {
            Content = content,
        };
        var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        if (response.StatusCode != HttpStatusCode.OK && response.StatusCode != HttpStatusCode.NoContent)
        {
            var errorBody = await response.Content.ReadAsStringAsync();
            throw new InvalidOperationException($"S3 PUT failed: {(int)response.StatusCode} {response.StatusCode} url={presignedUrl} body={errorBody}");
        }

        return response.StatusCode;
    }

    /// <summary>Size of the stored object (null = missing), via the S3 API.</summary>
    private async Task<long?> StatSizeAsync(string key)
    {
        try
        {
            var stat = await _s3.StatObjectAsync(new StatObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(key));
            return stat.Size;
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            return null;
        }
    }

    /// <summary>
    /// A valid GLB container: magic "glTF", version 2, totalLength = the
    /// requested size, the rest zero padding.
    /// </summary>
    private static byte[] GlbBytes(int totalSize)
    {
        var bytes = new byte[totalSize];
        Encoding.ASCII.GetBytes("glTF").CopyTo(bytes, 0);
        bytes[4] = 2; // version 2 (little-endian int32, low byte)
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(
            bytes.AsSpan(8, 4), totalSize);
        return bytes;
    }

    [Fact]
    public async Task Create_Upload_Complete_ProducesReadyModel()
    {
        var (sub, token) = Owner();
        var (id, uploadUrl, body) = await CreateModelAsync(token, "scene.glb", 12);

        // The URL is signed against the configured PUBLIC endpoint (never
        // the internal one), the key is built server-side from owner+id.
        Assert.StartsWith($"http://{ModelsAppFactory.StorageEndpoint}/", uploadUrl);
        Assert.Contains($"/{sub}/", uploadUrl);
        Assert.Contains($"/{id}/original/scene.glb", uploadUrl);

        // Expiry: short window, in the future.
        var expiresAt = body.GetProperty("expiresAt").GetDateTimeOffset().UtcDateTime;
        Assert.InRange(expiresAt, DateTime.UtcNow.AddMinutes(14), DateTime.UtcNow.AddMinutes(16));

        // Upload directly to storage (the browser's part), then complete.
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(12)));
        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        var completeJson = await complete.Content.ReadAsStringAsync();
        using var completeDoc = JsonDocument.Parse(completeJson);
        // complete() only QUEUES (Uploaded -> Processing + ModelUploaded); the
        // body was produced before the test processor drained the queue, so it
        // reports Processing. Ready arrives once the event is consumed.
        Assert.Equal("Processing", completeDoc.RootElement.GetProperty("status").GetString());

        var detail = await GetDetailAsync(token, id);
        Assert.Equal("Ready", detail.GetProperty("status").GetString());
        Assert.Equal(12, detail.GetProperty("sizeBytes").GetInt64());
        Assert.False(string.IsNullOrWhiteSpace(detail.GetProperty("downloadUrl").GetString()));
        Assert.False(string.IsNullOrWhiteSpace(detail.GetProperty("thumbnailUrl").GetString()));

        // The DTO must not expose S3 object keys as properties (the signed
        // URLs are the only place a key-shaped path is allowed to appear).
        Assert.DoesNotContain("ObjectKey", completeJson);
        Assert.DoesNotContain("originalObjectKey", detail.ToString());

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task Complete_WithoutUpload_Returns409_AndKeepsPending()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token);

        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.Conflict, complete.StatusCode);
        var json = await complete.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("missing_object", doc.RootElement.GetProperty("failureCode").GetString());

        // The model stays Pending (retryable) with no URLs...
        var detail = await GetDetailAsync(token, id);
        Assert.Equal("Pending", detail.GetProperty("status").GetString());
        Assert.Equal(JsonValueKind.Null, detail.GetProperty("downloadUrl").ValueKind);
        Assert.Equal(JsonValueKind.Null, detail.GetProperty("thumbnailUrl").ValueKind);

        // ...and a retry after the upload succeeds.
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(12)));
        var retry = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        Assert.Equal("Ready", (await GetDetailAsync(token, id)).GetProperty("status").GetString());

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task SizeMismatch_MarksFailed_DeletesObject_Returns422()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token, "m.glb", 12);

        // The client uploads 13 bytes against a declared 12 (the presigned
        // PUT cannot stop it — ADR 0021 §3; complete must).
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(13)));
        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, complete.StatusCode);
        var json = await complete.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("size_mismatch", doc.RootElement.GetProperty("failureCode").GetString());

        // The model is Failed with a user-facing reason (no internals)...
        var detail = await GetDetailAsync(token, id);
        Assert.Equal("Failed", detail.GetProperty("status").GetString());
        Assert.False(string.IsNullOrWhiteSpace(detail.GetProperty("failureReason").GetString()));
        Assert.Equal(JsonValueKind.Null, detail.GetProperty("downloadUrl").ValueKind);

        // ...and the object is deleted from storage.
        var key = await DbQuery.StoredObjectKeyAsync(id);
        Assert.NotNull(key);
        Assert.Null(await StatSizeAsync(key!));

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task OverLimitUpload_MarksFailed_Returns422()
    {
        var (_, token) = Owner();
        // The test factory pins MaxUploadBytes to this value.
        const long maxUploadBytes = 10_485_760;
        var overLimit = (int)maxUploadBytes + 1;

        // Declaring over the limit is rejected at create...
        var badCreate = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: new { name = "big", fileName = "big.glb", sizeBytes = overLimit, contentType = "model/gltf-binary" },
            jwtToken: token);
        Assert.Equal(HttpStatusCode.BadRequest, badCreate.StatusCode);

        // ...and uploading more than the limit (against a small declared
        // size) is caught by the actual-size check at complete.
        var (id, uploadUrl, _) = await CreateModelAsync(token, "big.glb", 12);
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(overLimit)));
        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, complete.StatusCode);
        var json = await complete.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("size_mismatch", doc.RootElement.GetProperty("failureCode").GetString());

        var detail = await GetDetailAsync(token, id);
        Assert.Equal("Failed", detail.GetProperty("status").GetString());

        var key = await DbQuery.StoredObjectKeyAsync(id);
        Assert.Null(await StatSizeAsync(key!));

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task NonGlbObject_MarksFailed_Returns422()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token, "text.glb", 16);

        var junk = Encoding.ASCII.GetBytes("XXXXXXXXXXXXXXXX");
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, junk));
        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.UnprocessableEntity, complete.StatusCode);
        var json = await complete.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        Assert.Equal("not_glb", doc.RootElement.GetProperty("failureCode").GetString());

        Assert.Equal("Failed", (await GetDetailAsync(token, id)).GetProperty("status").GetString());

        var key = await DbQuery.StoredObjectKeyAsync(id);
        Assert.Null(await StatSizeAsync(key!));

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task Complete_IsIdempotent()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token);
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(12)));

        var firstComplete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.OK, firstComplete.StatusCode);
        // Re-calls answer 200 with the current state (Ready).
        for (var i = 0; i < 2; i++)
        {
            var again = await CompleteAsync(token, id);
            Assert.Equal(HttpStatusCode.OK, again.StatusCode);
            var json = await again.Content.ReadAsStringAsync();
            using var doc = JsonDocument.Parse(json);
            Assert.Equal("Ready", doc.RootElement.GetProperty("status").GetString());
        }

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task ParallelComplete_ProducesSingleReadyModel()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token);
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(12)));

        var responses = await Task.WhenAll(
            Enumerable.Range(0, 5).Select(_ => CompleteAsync(token, id)));

        // The winner finalizes; the losers re-read the current state —
        // every caller gets a consistent 200, and exactly one row exists.
        Assert.All(responses, r => Assert.Equal(HttpStatusCode.OK, r.StatusCode));

        // The per-call drains can finish before the last of the concurrent
        // publishers enqueued the model; let the "worker" run until it settles
        // (the invariant below is unchanged: exactly one Ready row).
        //
        // The deadline is a *readiness budget*, not an assertion: under a loaded
        // host (a dev stack, two test stands and a Playwright run at the same
        // time) the in-process drain can be scheduled seconds later. Waiting for
        // the state instead of sleeping a fixed amount is the deterministic
        // version, and a lost event still fails the assertion.
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var settled = await _factory.Services.GetRequiredService<TestProcessor>()
                .DrainUntilAsync(context, Guid.Parse(id), ModelStatus.Ready, TimeSpan.FromSeconds(30));
            Assert.Equal(ModelStatus.Ready, settled);
        }

        var detail = await GetDetailAsync(token, id);
        Assert.Equal("Ready", detail.GetProperty("status").GetString());
        Assert.Equal(12, detail.GetProperty("sizeBytes").GetInt64());

        await DeleteModelAsync(token, id);
    }

    [Fact]
    public async Task OtherUser_CannotCompleteOrDelete_ForeignIdIs404()
    {
        var (_, ownerToken) = Owner("owner");
        var (_, otherToken) = Owner("other");
        var (id, _, _) = await CreateModelAsync(ownerToken);

        var otherComplete = await CompleteAsync(otherToken, id);
        Assert.Equal(HttpStatusCode.NotFound, otherComplete.StatusCode);

        var otherDelete = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{id}",
            jwtToken: otherToken);
        Assert.Equal(HttpStatusCode.NotFound, otherDelete.StatusCode);

        var missing = await CompleteAsync(ownerToken, Guid.NewGuid().ToString("D"));
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);

        // The row survived.
        Assert.Equal("Pending", (await GetDetailAsync(ownerToken, id)).GetProperty("status").GetString());

        await DeleteModelAsync(ownerToken, id);
    }

    [Fact]
    public async Task PendingQuota_Returns429_UntilAPendingModelIsResolved()
    {
        var (_, token) = Owner();

        // Quota in the test factory is 3: three pending creates fit, the
        // fourth is refused (abandoned uploads do not pile up).
        var created = new List<(string Id, string UploadUrl)>();
        for (var i = 0; i < 3; i++)
        {
            var (id, url, _) = await CreateModelAsync(token, $"q{i}.glb");
            created.Add((id, url));
        }

        var overQuota = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: new { name = "over", fileName = "q3.glb", sizeBytes = 12L, contentType = "model/gltf-binary" },
            jwtToken: token);
        Assert.Equal(HttpStatusCode.TooManyRequests, overQuota.StatusCode);

        // Resolving one pending model (complete) frees a slot...
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(created[0].UploadUrl, GlbBytes(12)));
        var resolvedComplete = await CompleteAsync(token, created[0].Id);
        Assert.Equal(HttpStatusCode.OK, resolvedComplete.StatusCode);
        var afterResolution = await CreateModelAsync(token, "q3.glb");

        // ...but the quota is enforced again once 3 pendings remain.
        var stillOver = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: new { name = "over2", fileName = "q4.glb", sizeBytes = 12L, contentType = "model/gltf-binary" },
            jwtToken: token);
        Assert.Equal(HttpStatusCode.TooManyRequests, stillOver.StatusCode);

        // Cleanup: resolve or delete the remaining pendings.
        await DeleteModelAsync(token, afterResolution.Id);
        for (var i = 1; i < created.Count; i++)
        {
            await DeleteModelAsync(token, created[i].Id);
        }
        await DeleteModelAsync(token, created[0].Id);
    }

    public static TheoryData<string?, string?, long, string?> InvalidCreateFields() => new()
    {
        { null, "a.glb", 12, "model/gltf-binary" },           // name null
        { "", "a.glb", 12, "model/gltf-binary" },              // name empty
        { new string('x', 256), "a.glb", 12, "model/gltf-binary" }, // name too long
        { "ok", null, 12, "model/gltf-binary" },               // fileName null
        { "ok", "", 12, "model/gltf-binary" },                 // fileName empty
        { "ok", "evil.txt", 12, "model/gltf-binary" },         // extension not allowed
        { "ok", new string('y', 300) + ".glb", 12, "model/gltf-binary" }, // fileName too long
        { "ok", "a.glb", 0, "model/gltf-binary" },             // size zero
        { "ok", "a.glb", -1, "model/gltf-binary" },            // size negative
        { "ok", "a.glb", 10_485_761, "model/gltf-binary" },    // size over the limit
        { "ok", "a.glb", 12, null },                           // contentType null
        { "ok", "a.glb", 12, "" },                             // contentType empty
        { "bad\u0000name", "a.glb", 12, "model/gltf-binary" },  // name with a control character
    };

    [Theory]
    [MemberData(nameof(InvalidCreateFields))]
    public async Task Create_InvalidFields_Return400(string? name, string? fileName, long sizeBytes, string? contentType)
    {
        var (_, token) = Owner();
        var response = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: new { name, fileName, sizeBytes, contentType },
            jwtToken: token);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Create_SanitizesFileName_BaseNameAndControlCharacters()
    {
        var (sub, token) = Owner();

        // A path (any separator) is reduced to the base name...
        var (id, uploadUrl, _) = await CreateModelAsync(token, "dir/sub/scene.glb");
        Assert.Contains("/original/scene.glb", uploadUrl);
        Assert.Contains($"/{sub}/", uploadUrl);
        await DeleteModelAsync(token, id);

        // Control characters are stripped, the rest survives. The model name
        // is a separate (clean) value: control characters are rejected in the
        // name itself (see Create_InvalidFields_Return400).
        var (id2, uploadUrl2, _) = await CreateModelAsync(
            token, "bad\u0000name.glb", 12, name: "bad name");
        Assert.Contains("/original/badname.glb", uploadUrl2);
        await DeleteModelAsync(token, id2);
    }

    [Fact]
    public async Task Cleanup_RemovesExpiredPending_ModelsAndObjects()
    {
        var (_, token) = Owner();
        var (id, uploadUrl, _) = await CreateModelAsync(token, "old.glb", 12);
        var key = await DbQuery.StoredObjectKeyAsync(id);
        Assert.NotNull(key);

        // Upload the object, then backdate the model past the 6 h deadline
        // (the tests substitute the deadline instead of waiting).
        Assert.Equal(HttpStatusCode.OK, await PutToS3Async(uploadUrl, GlbBytes(12)));
        await DbQuery.BackdateModelAsync(id, DateTime.UtcNow.AddHours(-25));

        // A fresh pending model must survive the pass.
        var (freshId, _, _) = await CreateModelAsync(token, "fresh.glb", 12);

        using var scope = _factory.Services.CreateScope();
        var cleanup = scope.ServiceProvider.GetRequiredService<PendingModelCleanupService>();
        var removed = await cleanup.RunOnceAsync();
        Assert.True(removed >= 1, $"expected at least one removed model, got {removed}");

        // The expired model: row and object are gone...
        Assert.Null(await DbQuery.StoredObjectKeyAsync(id));
        Assert.Null(await StatSizeAsync(key!));

        // ...the fresh one is untouched.
        Assert.Equal("Pending", (await GetDetailAsync(token, freshId)).GetProperty("status").GetString());
        await DeleteModelAsync(token, freshId);
    }
}

/// <summary>
/// The presigned URL must be signed against the configured public endpoint
/// — the internal (cluster) host must never appear in it (a browser cannot
/// reach it, and leaking it is undesirable).
/// </summary>
public sealed class PresignedPublicEndpointTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;

    public PresignedPublicEndpointTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _factory = new ModelsAppFactory(_jwks.Url)
        {
            ExtraConfig = new Dictionary<string, string?>
            {
                ["Minio:PublicEndpoint"] = "http://public-storage.example:9000",
            },
        };
    }

    public async Task InitializeAsync()
    {
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    [Fact]
    public async Task PresignedUrl_UsesPublicEndpoint_NeverTheInternalHost()
    {
        var sub = Guid.NewGuid().ToString("D");
        var token = TestTokens.MakeRs256(_key, Kid, sub: sub, login: "public");

        var response = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models",
            body: new { name = "m", fileName = "m.glb", sizeBytes = 12, contentType = "model/gltf-binary" },
            jwtToken: token);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var json = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        var uploadUrl = doc.RootElement.GetProperty("uploadUrl").GetString()!;

        Assert.StartsWith("http://public-storage.example:9000/", uploadUrl);
        Assert.DoesNotContain(ModelsAppFactory.StorageEndpoint, uploadUrl);
    }
}
