using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Minio.DataModel.Args;
using ThreePaint.Models.Options;
using ThreePaint.Models.Services;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Versions and downloads (step 6.5c-1, TD-59, ADR 0010 §10/§11).
///
/// A user paints a model, Processing rebuilds it and writes per-version
/// artifacts; the viewer then needs the version list (original + every painted
/// version with its own GLB/preview) and a download that hands the user the
/// PROCESSED file. The processed download is gated by
/// <see cref="IUserLimits.CanDownloadProcessed"/> in one place — the original
/// upload stays available to its owner. Foreign models answer 404, never 403.
/// </summary>
public sealed class VersionsTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly HttpClient _http = new();
    private readonly IMinioClient _s3;

    public VersionsTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _factory = new ModelsAppFactory(_jwks.Url);
        _s3 = new MinioClient()
            .WithEndpoint(ModelsAppFactory.StorageEndpoint)
            .WithCredentials("app", "app")
            .Build();
    }

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        _http.Dispose();
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    private static string Owner() => Guid.NewGuid().ToString("D");

    private string Token(string sub) => TestTokens.MakeRs256(_key, Kid, sub: sub, login: "paint");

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
        using var put = new HttpRequestMessage(HttpMethod.Put, json.GetProperty("uploadUrl").GetString())
        {
            Content = new ByteArrayContent(bytes),
        };
        Assert.Equal(HttpStatusCode.OK, (await _http.SendAsync(put)).StatusCode);
        var complete = await ApiHelpers.Send(_factory, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainAsync();
        return id;
    }

    /// <summary>Minimal valid PNG (signature + IHDR + IEND) at the given size.</summary>
    private static byte[] PngBytes(int width, int height)
    {
        using var stream = new MemoryStream();
        stream.Write([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        var ihdr = new byte[13];
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(0, 4), width);
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(ihdr.AsSpan(4, 4), height);
        ihdr[8] = 8;
        ihdr[9] = 6;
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
        stream.Write(new byte[4]);
    }

    /// <summary>Creates, uploads and applies the first paint version.</summary>
    private async Task<int> ApplyVersionAsync(string owner, string modelId)
    {
        var response = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures",
            body: new Dictionary<string, object?>
            {
                ["baseVersion"] = 0,
                ["targets"] = new[]
                {
                    new Dictionary<string, object?> { ["materialIndex"] = 0, ["width"] = 32, ["height"] = 32 },
                },
            },
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement;
        var version = body.GetProperty("version").GetInt32();

        using var content = new ByteArrayContent(PngBytes(32, 32));
        content.Headers.TryAddWithoutValidation("Content-Type", "image/png");
        using var put = new HttpRequestMessage(
            HttpMethod.Put, body.GetProperty("uploads")[0].GetProperty("uploadUrl").GetString())
        {
            Content = content,
        };
        Assert.Equal(HttpStatusCode.OK, (await _http.SendAsync(put)).StatusCode);

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/complete",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();
        return version;
    }

    private static async Task<JsonElement> GetJsonAsync(ModelsAppFactory factory, string path, string token)
    {
        var response = await ApiHelpers.Send(factory, HttpMethod.Get, path, jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement;
    }

    [Fact]
    public async Task Versions_returns_the_original_upload_and_every_painted_version()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var version = await ApplyVersionAsync(owner, modelId);

        var json = await GetJsonAsync(_factory, $"/api/models/{modelId}/versions", Token(owner));
        var original = json.GetProperty("original");
        Assert.Equal("paint-cube.glb", original.GetProperty("name").GetString());
        Assert.False(string.IsNullOrEmpty(original.GetProperty("downloadUrl").GetString()));

        var versions = json.GetProperty("versions");
        Assert.Equal(1, versions.GetArrayLength());
        var first = versions[0];
        Assert.Equal(version, first.GetProperty("version").GetInt32());
        Assert.Equal("Applied", first.GetProperty("status").GetString());
        Assert.True(first.GetProperty("isCurrent").GetBoolean());
        // The rebuild reports its own artifacts, so every version is viewable.
        Assert.False(string.IsNullOrEmpty(first.GetProperty("modelUrl").GetString()));
        Assert.False(string.IsNullOrEmpty(first.GetProperty("previewUrl").GetString()));
        Assert.False(string.IsNullOrEmpty(first.GetProperty("textureUrl").GetString()));
    }

    [Fact]
    public async Task Download_latest_hands_out_the_rebuilt_glb_under_a_readable_name()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var version = await ApplyVersionAsync(owner, modelId);

        var response = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/download?version=latest&target=glb",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Contains($"-v{version}.glb", response.Content.Headers.ContentDisposition!.FileName);
        var bytes = await response.Content.ReadAsByteArrayAsync();
        Assert.True(bytes.Length >= 4);
        Assert.Equal("glTF", System.Text.Encoding.ASCII.GetString(bytes, 0, 4));
    }

    [Fact]
    public async Task Download_original_is_allowed_and_processed_is_gated_by_the_limit()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        await ApplyVersionAsync(owner, modelId);

        await using var restricted = new ModelsAppFactory(_jwks.Url)
        {
            TestServices = services =>
            {
                services.RemoveAll<IUserLimits>();
                services.AddSingleton<IUserLimits>(new NoProcessedDownloadLimits());
            },
        };

        var original = await ApiHelpers.Send(
            restricted, HttpMethod.Get, $"/api/models/{modelId}/download?version=original&target=original",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, original.StatusCode);

        var processed = await ApiHelpers.Send(
            restricted, HttpMethod.Get, $"/api/models/{modelId}/download?version=latest&target=glb",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.Forbidden, processed.StatusCode);
        var problem = JsonDocument.Parse(await processed.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("download_not_allowed", problem.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task Versions_and_download_are_owner_scoped()
    {
        var owner = Owner();
        var other = Owner();
        var modelId = await ReadyModelAsync(owner);
        await ApplyVersionAsync(owner, modelId);

        foreach (var path in new[]
                 {
                     $"/api/models/{modelId}/versions",
                     $"/api/models/{modelId}/download?version=latest",
                     $"/api/models/{Guid.NewGuid()}/versions",
                 })
        {
            var response = await ApiHelpers.Send(_factory, HttpMethod.Get, path, jwtToken: Token(other));
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        }
    }

    [Fact]
    public async Task Restore_creates_a_new_version_that_reuses_the_saved_texture()
    {
        var owner = Owner();
        var modelId = await ReadyModelAsync(owner);
        var version = await ApplyVersionAsync(owner, modelId);

        var restore = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/textures/{version}/restore",
            jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, restore.StatusCode);
        var body = JsonDocument.Parse(await restore.Content.ReadAsStringAsync()).RootElement;
        var restored = body.GetProperty("version").GetInt32();
        Assert.Equal(version + 1, restored);
        Assert.Equal("Processing", body.GetProperty("modelStatus").GetString());

        var json = await GetJsonAsync(_factory, $"/api/models/{modelId}/versions", Token(owner));
        var current = json.GetProperty("versions")[0];
        Assert.Equal(restored, current.GetProperty("version").GetInt32());
        Assert.True(current.GetProperty("isCurrent").GetBoolean());
        // The rollback is honest about where it came from (ADR 0010 §10).
        Assert.Equal(version, current.GetProperty("restoredFromVersion").GetInt32());

        await _factory.Services.GetRequiredService<TestProcessor>().DrainTexturesAsync();
        var detail = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{modelId}", jwtToken: Token(owner));
        Assert.Equal("Ready", JsonDocument.Parse(await detail.Content.ReadAsStringAsync())
            .RootElement.GetProperty("status").GetString());
    }

    /// <summary>A user without the processed-download right (future premium tier).</summary>
    private sealed class NoProcessedDownloadLimits : IUserLimits
    {
        public long MaxUploadBytes => 16 * 1024 * 1024;
        public int MaxTextureDimension => 2048;
        public int KeepVersions => 20;
        public int MaxConcurrentJobs => 2;
        public TextureOptions Textures { get; } = new();
        public bool CanDownloadProcessed => false;
        public int MaxPaintedMaterials => 8;
        public long MaxPaintVersionBytes => 64L * 1024 * 1024;
        public int MaxAtlasSize => 2048;
        public int MaxAtlasTriangles => 300_000;
    }
}
