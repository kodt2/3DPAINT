using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Minio.DataModel.Args;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;
using ThreePaint.Models.Services;
using ThreePaint.Models.Workers;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Paint slice 1 API (step 6.5a, ADR 0010 §10): create a Pending version with a
/// presigned PUT, verify the uploaded PNG, arbitrate versions through
/// baseVersion, make the new version current (previous one becomes Superseded),
/// queue the rebuild and keep the history prunable.
///
/// The storage PUT/HEAD go straight to the stand's S3, like a browser would;
/// the rebuild itself is replayed by <see cref="TestProcessor"/>.
/// </summary>
public sealed class TextureTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly HttpClient _http = new();
    private readonly IMinioClient _s3;

    public TextureTests()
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

    private async Task<bool> ObjectExistsAsync(string key)
    {
        try
        {
            await _s3.StatObjectAsync(new StatObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(key));
            return true;
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            return false;
        }
    }

    private string Owner(string login = "paint") =>
        Guid.NewGuid().ToString("D");

    private string Token(string sub) => TestTokens.MakeRs256(_key, Kid, sub: sub, login: "paint");

    /// <summary>Creates a Ready model with UVs through the real upload flow.</summary>
    private async Task<string> ReadyModelAsync(string owner)
    {
        var token = Token(owner);
        var create = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models", body: new Dictionary<string, object?>
        {
            ["name"] = "paint-cube.glb",
            ["fileName"] = "paint-cube.glb",
            ["sizeBytes"] = 12,
            ["contentType"] = "model/gltf-binary",
        }, jwtToken: token);
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var json = JsonDocument.Parse(await create.Content.ReadAsStringAsync()).RootElement;
        var id = json.GetProperty("id").GetString()!;

        var bytes = new byte[12];
        System.Text.Encoding.ASCII.GetBytes("glTF").CopyTo(bytes, 0);
        bytes[4] = 2;
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(8, 4), 12);

        using var put = new HttpRequestMessage(HttpMethod.Put, json.GetProperty("uploadUrl").GetString());
        put.Content = new ByteArrayContent(bytes);
        Assert.Equal(HttpStatusCode.OK, (await _http.SendAsync(put)).StatusCode);

        var complete = await ApiHelpers.Send(_factory, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainAsync();

        // The stand's processor marks the model Ready with has_uv = true.
        return id;
    }

    /// <summary>Minimal valid PNG of the given size (signature + IHDR + IEND).</summary>
    private static byte[] PngBytes(int width, int height)
    {
        using var stream = new MemoryStream();
        stream.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        var ihdr = new byte[13];
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(0, 4), width);
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(4, 4), height);
        ihdr[8] = 8;   // bit depth
        ihdr[9] = 6;   // colour type RGBA
        WriteChunk(stream, "IHDR", ihdr);
        WriteChunk(stream, "IEND", []);
        return stream.ToArray();
    }

    private static void WriteChunk(Stream stream, string type, byte[] data)
    {
        var length = new byte[4];
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(length, data.Length);
        stream.Write(length);
        var name = System.Text.Encoding.ASCII.GetBytes(type);
        stream.Write(name);
        stream.Write(data);
        stream.Write(new byte[4]); // CRC: not validated by the service (header only)
    }

    private async Task<(int Status, JsonElement Body, string Raw)> CreateTextureAsync(
        string owner, string modelId, int baseVersion = 0, int width = 32, int height = 32)
    {
        var response = await ApiHelpers.Send(
            _factory,
            HttpMethod.Post,
            $"/api/models/{modelId}/textures",
            body: new Dictionary<string, object?>
            {
                ["baseVersion"] = baseVersion,
                // Step 6.5c-3: a save is a list of material targets.
                ["targets"] = new[]
                {
                    new Dictionary<string, object?>
                    {
                        ["materialIndex"] = 0,
                        ["width"] = width,
                        ["height"] = height,
                    },
                },
            },
            jwtToken: Token(owner));
        var raw = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(raw) ? "null" : raw);
        return ((int)response.StatusCode, doc.RootElement.Clone(), raw);
    }

    private async Task<HttpStatusCode> PutTextureAsync(string url, byte[] png)
    {
        using var content = new ByteArrayContent(png);
        content.Headers.TryAddWithoutValidation("Content-Type", "image/png");
        using var request = new HttpRequestMessage(HttpMethod.Put, url) { Content = content };
        var response = await _http.SendAsync(request);
        return response.StatusCode;
    }

    [Fact]
    public async Task Save_PaintsTheModel_AndMakesTheVersionCurrent()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateTextureAsync(owner, modelId);
        Assert.Equal(201, create.Status);
        var version = create.Body.GetProperty("version").GetInt32();
        var uploadUrl = create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!;
        // The response carries the presigned URL (which contains the key by
        // construction) but never the key as a field (ADR 0021 §6).
        Assert.DoesNotContain("objectKey", create.Raw);
        Assert.DoesNotContain("textureKey", create.Raw);

        Assert.Equal(HttpStatusCode.OK, await PutTextureAsync(uploadUrl, PngBytes(32, 32)));

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        var body = JsonDocument.Parse(await complete.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("Applied", body.GetProperty("status").GetString());
        Assert.Equal("Processing", body.GetProperty("modelStatus").GetString());

        // The rebuild is queued: the stand's processor replays it.
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();
        var detail = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}", jwtToken: Token(owner));
        var detailJson = JsonDocument.Parse(await detail.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("Ready", detailJson.GetProperty("status").GetString());

        var list = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        var versions = JsonDocument.Parse(await list.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal(1, versions.GetArrayLength());
        Assert.Equal(version, versions[0].GetProperty("version").GetInt32());
        Assert.Equal("Applied", versions[0].GetProperty("status").GetString());
        Assert.Equal(32, versions[0].GetProperty("width").GetInt32());
        Assert.False(versions[0].GetProperty("downloadUrl").ValueKind == JsonValueKind.Null);

        // The object is where the contract says it is.
        var stat = await _s3.StatObjectAsync(new StatObjectArgs()
            .WithBucket(ModelsAppFactory.Bucket)
            .WithObject($"{owner}/{modelId}/textures/v{version}/m0.png"));
        Assert.True(stat.Size > 0);
    }

    [Fact]
    public async Task SecondSave_SupersedesTheFirst_AndOldVersionStopsBeingCurrent()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var first = await CreateTextureAsync(owner, modelId);
        var v1 = first.Body.GetProperty("version").GetInt32();
        await PutTextureAsync(first.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
        await ApiHelpers.Send(_factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{v1}/complete", jwtToken: Token(owner));
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();

        var second = await CreateTextureAsync(owner, modelId, baseVersion: v1);
        Assert.Equal(201, second.Status);
        var v2 = second.Body.GetProperty("version").GetInt32();
        Assert.Equal(v1 + 1, v2);
        await PutTextureAsync(second.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
        await ApiHelpers.Send(_factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{v2}/complete", jwtToken: Token(owner));

        var list = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        var versions = JsonDocument.Parse(await list.Content.ReadAsStringAsync()).RootElement.EnumerateArray().ToList();
        Assert.Equal(2, versions.Count);
        Assert.Equal("Applied", versions.First(v => v.GetProperty("version").GetInt32() == v2).GetProperty("status").GetString());
        Assert.Equal("Superseded", versions.First(v => v.GetProperty("version").GetInt32() == v1).GetProperty("status").GetString());
    }

    [Fact]
    public async Task StaleBaseVersion_IsAConflict_WithTheCurrentVersion()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var first = await CreateTextureAsync(owner, modelId);
        var v1 = first.Body.GetProperty("version").GetInt32();
        await PutTextureAsync(first.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
        await ApiHelpers.Send(_factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{v1}/complete", jwtToken: Token(owner));
        // The rebuild must finish before the model can be painted again.
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();

        // A second tab still believes it is at version 0.
        var stale = await CreateTextureAsync(owner, modelId, baseVersion: 0);
        Assert.Equal(409, stale.Status);
        Assert.Equal("texture_version_conflict", stale.Body.GetProperty("failureCode").GetString());
        Assert.Equal(v1, stale.Body.GetProperty("currentVersion").GetInt32());
    }

    [Fact]
    public async Task ModelWithoutUv_IsRefused()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        // Flip the flag the way a model without UVs would come back.
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await context.Models.FindAsync(Guid.Parse(modelId));
            model!.has_uv = false;
            await context.SaveChangesAsync();
        }

        var create = await CreateTextureAsync(owner, modelId);
        Assert.Equal(409, create.Status);
        Assert.Equal("texture_requires_uv", create.Body.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task NotReadyModel_IsRefused()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await context.Models.FindAsync(Guid.Parse(modelId));
            model!.status = Domain.ModelStatus.Processing;
            await context.SaveChangesAsync();
        }

        var create = await CreateTextureAsync(owner, modelId);
        Assert.Equal(409, create.Status);
        Assert.Equal("model_not_ready", create.Body.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task ForeignModel_Is404()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateTextureAsync("00000000-0000-0000-0000-000000000001", modelId);
        Assert.Equal(404, create.Status);

        var list = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/textures",
            jwtToken: Token("00000000-0000-0000-0000-000000000002"));
        Assert.Equal(HttpStatusCode.NotFound, list.StatusCode);
    }

    [Fact]
    public async Task UploadThatIsNotAPng_IsRefusedAtComplete()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var create = await CreateTextureAsync(owner, modelId);
        var version = create.Body.GetProperty("version").GetInt32();

        // Right size, wrong bytes.
        await PutTextureAsync(create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, new byte[400]);

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, complete.StatusCode);
        var body = JsonDocument.Parse(await complete.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("texture_invalid", body.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task PngWithOtherDimensionsThanDeclared_IsRefused()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var create = await CreateTextureAsync(owner, modelId, width: 64, height: 64);
        var version = create.Body.GetProperty("version").GetInt32();

        await PutTextureAsync(create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.UnprocessableEntity, complete.StatusCode);
        Assert.Equal(
            "texture_invalid",
            JsonDocument.Parse(await complete.Content.ReadAsStringAsync()).RootElement.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task DimensionsAboveTheLimit_AreRefusedAtCreate()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateTextureAsync(owner, modelId, width: 4096, height: 4096);
        Assert.Equal(409, create.Status);
        Assert.Equal("texture_dimension_exceeded", create.Body.GetProperty("failureCode").GetString());
    }

    private async Task<(int Status, JsonElement Body)> CreateMultiAsync(
        string owner, string modelId, params (int MaterialIndex, int Width, int Height)[] targets)
    {
        var body = new Dictionary<string, object?>
        {
            ["baseVersion"] = 0,
            ["targets"] = targets
                .Select(t => new Dictionary<string, object?>
                {
                    ["materialIndex"] = t.MaterialIndex,
                    ["width"] = t.Width,
                    ["height"] = t.Height,
                })
                .ToArray(),
        };
        var response = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures", body: body, jwtToken: Token(owner));
        var raw = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(raw) ? "null" : raw);
        return ((int)response.StatusCode, doc.RootElement.Clone());
    }

    [Fact]
    public async Task MultiMaterial_Save_CreatesOneUploadPerMaterial_AndAppliesThemTogether()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateMultiAsync(owner, modelId, (0, 32, 32), (2, 32, 32));
        Assert.Equal(201, create.Status);
        var version = create.Body.GetProperty("version").GetInt32();
        var uploads = create.Body.GetProperty("uploads").EnumerateArray().ToList();
        Assert.Equal(2, uploads.Count);
        Assert.Equal(new[] { 0, 2 }, uploads.Select(u => u.GetProperty("materialIndex").GetInt32()).ToArray());

        // Each material has its own object, so two materials can never
        // overwrite each other's pixels again (the Mario/Spider-Man bug).
        foreach (var upload in uploads)
        {
            await PutTextureAsync(upload.GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
        }

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();

        var list = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        var rows = JsonDocument.Parse(await list.Content.ReadAsStringAsync()).RootElement
            .EnumerateArray().ToList();
        Assert.Equal(2, rows.Count);
        Assert.All(rows, r => Assert.Equal("Applied", r.GetProperty("status").GetString()));
        Assert.Equal(new[] { 0, 2 }, rows.Select(r => r.GetProperty("materialIndex").GetInt32()).OrderBy(i => i).ToArray());
        Assert.All(rows, r => Assert.False(r.GetProperty("downloadUrl").ValueKind == JsonValueKind.Null));

        foreach (var index in new[] { 0, 2 })
        {
            Assert.True(
                await ObjectExistsAsync($"{owner}/{modelId}/textures/v{version}/m{index}.png"),
                $"object of material {index} is missing");
        }

        // The version list groups the material rows into ONE version and says
        // how many materials it paints.
        var versions = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/versions", jwtToken: Token(owner));
        var versionRows = JsonDocument.Parse(await versions.Content.ReadAsStringAsync()).RootElement
            .GetProperty("versions").EnumerateArray().ToList();
        Assert.Single(versionRows);
        Assert.Equal(2, versionRows[0].GetProperty("materialCount").GetInt32());
    }

    [Fact]
    public async Task MultiMaterial_CompleteIsAtomic_AMissingUploadAppliesNothing()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateMultiAsync(owner, modelId, (0, 32, 32), (1, 32, 32));
        var version = create.Body.GetProperty("version").GetInt32();
        var uploads = create.Body.GetProperty("uploads").EnumerateArray().ToList();
        // Upload only the first material: the second PUT never happened.
        await PutTextureAsync(uploads[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.Conflict, complete.StatusCode);
        Assert.Equal(
            "missing_object",
            JsonDocument.Parse(await complete.Content.ReadAsStringAsync()).RootElement
                .GetProperty("failureCode").GetString());

        // Nothing was applied: the version is still Pending and the model is
        // still Ready (a half-saved version must never become the paint).
        var rows = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        Assert.All(
            JsonDocument.Parse(await rows.Content.ReadAsStringAsync()).RootElement.EnumerateArray(),
            r => Assert.Equal("Pending", r.GetProperty("status").GetString()));
        var detail = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}", jwtToken: Token(owner));
        Assert.Equal(
            "Ready",
            JsonDocument.Parse(await detail.Content.ReadAsStringAsync()).RootElement.GetProperty("status").GetString());
    }

    [Fact]
    public async Task MultiMaterial_DuplicateIndex_IsRejected()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateMultiAsync(owner, modelId, (1, 32, 32), (1, 32, 32));
        Assert.Equal(400, create.Status);
        Assert.Equal("texture_invalid", create.Body.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task MultiMaterial_TooManyTargets_IsRejected()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var targets = Enumerable.Range(0, 9).Select(i => (i, 32, 32)).ToArray();
        var create = await CreateMultiAsync(owner, modelId, targets);
        Assert.Equal(409, create.Status);
        Assert.Equal("texture_too_many_materials", create.Body.GetProperty("failureCode").GetString());

        var empty = await CreateMultiAsync(owner, modelId);
        Assert.Equal(400, empty.Status);
        Assert.Equal("texture_invalid", empty.Body.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task CompleteIsIdempotent()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var create = await CreateTextureAsync(owner, modelId);
        var version = create.Body.GetProperty("version").GetInt32();
        await PutTextureAsync(create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));

        var first = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();

        var second = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        Assert.Equal(
            "Applied",
            JsonDocument.Parse(await second.Content.ReadAsStringAsync()).RootElement.GetProperty("status").GetString());

        var list = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        Assert.Equal(1, JsonDocument.Parse(await list.Content.ReadAsStringAsync()).RootElement.GetArrayLength());
    }

    [Fact]
    public async Task Retention_KeepsTheLimit_AndPrunesOlderSupersededVersions()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        // Three saves; with KeepVersions = 1 only the newest Superseded row may
        // survive next to the current one.
        var previous = 0;
        for (var i = 0; i < 3; i++)
        {
            var create = await CreateTextureAsync(owner, modelId, baseVersion: previous);
            var version = create.Body.GetProperty("version").GetInt32();
            await PutTextureAsync(create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
            await ApiHelpers.Send(
                _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
            await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();
            previous = version;
        }

        // IUserLimits is a singleton built from configuration at start-up, so the
        // limit is lowered through a stand-local instance instead of the DI one.
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var storage = scope.ServiceProvider.GetRequiredService<IFileStorageService>();
            var options = new TextureOptions { KeepVersions = 1, MaxDimension = 2048 };
            var limits = new TestUserLimits(options);
            var service = new TextureRetentionService(
                context,
                storage,
                limits,
                scope.ServiceProvider.GetRequiredService<Microsoft.Extensions.Logging.ILogger<TextureRetentionService>>());
            await service.PruneSupersededAsync();
        }

        var list = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}/textures", jwtToken: Token(owner));
        var versions = JsonDocument.Parse(await list.Content.ReadAsStringAsync()).RootElement.EnumerateArray().ToList();
        // current (Applied) + one Superseded kept.
        Assert.Equal(2, versions.Count);
        Assert.Single(versions, v => v.GetProperty("status").GetString() == "Applied");

        // Decision 2026-12-13: pruning a version deletes its objects too — the
        // PNG, the rebuilt GLB and the preview of every removed version. The
        // kept rows must still own all three.
        var kept = versions.Select(v => v.GetProperty("version").GetInt32()).ToHashSet();
        foreach (var keptVersion in kept)
        {
            Assert.True(
                await ObjectExistsAsync($"{owner}/{modelId}/textures/v{keptVersion}/m0.png"),
                $"PNG of kept version {keptVersion} is gone");
        }

        for (var prunedVersion = 1; prunedVersion <= 3; prunedVersion++)
        {
            if (kept.Contains(prunedVersion))
            {
                continue;
            }
            Assert.False(
                await ObjectExistsAsync($"{owner}/{modelId}/textures/v{prunedVersion}/m0.png"),
                $"PNG of pruned version {prunedVersion} was not deleted");
            Assert.False(
                await ObjectExistsAsync($"{owner}/{modelId}/processed/v{prunedVersion}/model.glb"),
                $"GLB of pruned version {prunedVersion} was not deleted");
            Assert.False(
                await ObjectExistsAsync($"{owner}/{modelId}/preview/v{prunedVersion}/preview.webp"),
                $"preview of pruned version {prunedVersion} was not deleted");
        }
    }

    [Fact]
    public async Task DeletingAModel_DeletesItsOriginalsProcessedGlbVersionsAndPreviews()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);

        var create = await CreateTextureAsync(owner, modelId, baseVersion: 0);
        var version = create.Body.GetProperty("version").GetInt32();
        await PutTextureAsync(create.Body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString()!, PngBytes(32, 32));
        await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete", jwtToken: Token(owner));
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();

        // Collect the real keys from the database (the stand's processor points
        // the processed GLB at the original object instead of writing a copy,
        // so the keys must be read, not guessed).
        string[] keys;
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await context.Models.SingleAsync(m => m.id == Guid.Parse(modelId));
            var textures = await context.ModelTextures.Where(t => t.model_id == model.id).ToListAsync();
            keys = new[]
                {
                    model.original_object_key,
                    model.glb_object_key ?? string.Empty,
                    model.preview_object_key ?? string.Empty,
                }
                .Concat(textures.Select(t => t.object_key))
                .Concat(textures.Select(t => t.glb_key ?? string.Empty))
                .Concat(textures.Select(t => t.preview_key ?? string.Empty))
                .Where(k => !string.IsNullOrWhiteSpace(k))
                .Distinct()
                .ToArray();
        }
        Assert.Contains(keys, k => k.Contains($"/processed/v{version}/model.glb"));
        Assert.Contains(keys, k => k.Contains($"/preview/v{version}/preview.webp"));
        foreach (var key in keys)
        {
            Assert.True(await ObjectExistsAsync(key), $"{key} should exist before the delete");
        }

        var delete = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{modelId}", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.NoContent, delete.StatusCode);

        // Nothing of this model may stay in storage: a rebuilt GLB or a version
        // preview left behind is exactly what `make audit-storage` reports.
        foreach (var key in keys)
        {
            Assert.False(await ObjectExistsAsync(key), $"{key} survived the model delete");
        }

        // ...and no texture row may survive either: a row without its objects
        // is reported as "missing in S3" by the same audit.
        using (var scope = _factory.Services.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            Assert.False(
                await context.ModelTextures.AnyAsync(t => t.model_id == Guid.Parse(modelId)),
                "texture rows survived the model delete");
        }
    }
}

/// <summary>
/// A limits object with a lowered keep limit: <see cref="DefaultUserLimits"/> is
/// a singleton built from configuration at start-up, so a test that needs other
/// values builds its own instance (that is the whole point of the seam).
/// </summary>
internal sealed class TestUserLimits(TextureOptions options) : IUserLimits
{
    public long MaxUploadBytes => 16 * 1024 * 1024;
    public int MaxTextureDimension => options.MaxDimension;
    public int KeepVersions => options.KeepVersions;
    public int MaxConcurrentJobs => 2;
    public TextureOptions Textures => options;
    public bool CanDownloadProcessed => true;
    public int MaxPaintedMaterials => 8;
    public long MaxPaintVersionBytes => 64L * 1024 * 1024;
    public int MaxAtlasSize => 2048;
    public int MaxAtlasTriangles => 300_000;
}
