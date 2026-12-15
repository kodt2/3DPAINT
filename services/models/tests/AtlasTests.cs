using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Minio.DataModel.Args;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Temporary drawing unwrap API (step 6.5d-4a, ADR 0027): the model owns ONE
/// atlas per algorithm version, the request is idempotent and refuses models it
/// cannot unwrap, and the result arrives through <see cref="AtlasReadyConsumer"/>
/// / <see cref="AtlasFailedConsumer"/> with the same idempotency and cascade
/// rules as the rest of the event pipeline.
/// </summary>
public sealed class AtlasTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly HttpClient _http = new();
    private readonly IMinioClient _s3;

    public AtlasTests()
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

    [Fact]
    public async Task Request_builds_one_pending_atlas_and_is_idempotent()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = await ReadyModelAsync(owner);

        var first = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var firstBody = JsonDocument.Parse(await first.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("Pending", firstBody.GetProperty("status").GetString());
        Assert.Equal(1, firstBody.GetProperty("atlasVersion").GetInt32());

        // Asking again must NOT queue a second build (the unwrap is expensive).
        var second = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        var secondBody = JsonDocument.Parse(await second.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal(firstBody.GetProperty("id").GetString(), secondBody.GetProperty("id").GetString());

        var rows = await WithDb(async db => await db.ModelAtlases.CountAsync(a => a.model_id == Guid.Parse(modelId)));
        Assert.Equal(1, rows);
    }

    [Fact]
    public async Task Get_reports_the_atlas_and_atlas_missing_before_it_exists()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = await ReadyModelAsync(owner);
        var token = Token(owner);

        var missing = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/atlas", jwtToken: token);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        var missingBody = JsonDocument.Parse(await missing.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal(
            "atlas_missing",
            missingBody.GetProperty("failureCode").GetString());

        await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: token);

        var found = await ApiHelpers.Send(
            _factory, HttpMethod.Get, $"/api/models/{modelId}/atlas", jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, found.StatusCode);
        var body = JsonDocument.Parse(await found.Content.ReadAsStringAsync()).RootElement;
        Assert.Equal("Pending", body.GetProperty("status").GetString());
        Assert.Equal(JsonValueKind.Array, body.GetProperty("targets").ValueKind);
    }

    [Fact]
    public async Task A_foreign_or_unknown_model_is_a_404_without_a_code()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = await ReadyModelAsync(owner);
        var stranger = Token(Guid.NewGuid().ToString("D"));

        var foreign = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: stranger);
        Assert.Equal(HttpStatusCode.NotFound, foreign.StatusCode);

        var unknown = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{Guid.NewGuid()}/atlas", jwtToken: Token(owner));
        Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
    }

    [Fact]
    public async Task Request_refuses_a_model_that_is_not_ready_or_has_no_uv()
    {
        var owner = Guid.NewGuid().ToString("D");
        var token = Token(owner);
        var modelId = await ReadyModelAsync(owner);

        await WithDb(async db =>
        {
            var model = await db.Models.FirstAsync(m => m.id == Guid.Parse(modelId));
            model.has_uv = false;
            return await db.SaveChangesAsync();
        });

        var noUv = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: token);
        Assert.Equal(HttpStatusCode.Conflict, noUv.StatusCode);
        Assert.Equal(
            "atlas_requires_uv",
            JsonDocument.Parse(await noUv.Content.ReadAsStringAsync())
                .RootElement.GetProperty("failureCode").GetString());

        await WithDb(async db =>
        {
            var model = await db.Models.FirstAsync(m => m.id == Guid.Parse(modelId));
            model.has_uv = true;
            model.status = Domain.ModelStatus.Processing;
            return await db.SaveChangesAsync();
        });

        var notReady = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: token);
        Assert.Equal(HttpStatusCode.Conflict, notReady.StatusCode);
        Assert.Equal(
            "model_not_ready",
            JsonDocument.Parse(await notReady.Content.ReadAsStringAsync())
                .RootElement.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task Request_refuses_a_model_above_the_triangle_limit()
    {
        var owner = Guid.NewGuid().ToString("D");
        var token = Token(owner);
        var modelId = await ReadyModelAsync(owner);

        await WithDb(async db =>
        {
            var model = await db.Models.FirstAsync(m => m.id == Guid.Parse(modelId));
            model.face_count = 500_000;
            return await db.SaveChangesAsync();
        });

        var response = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: token);
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal(
            "atlas_too_large",
            JsonDocument.Parse(await response.Content.ReadAsStringAsync())
                .RootElement.GetProperty("failureCode").GetString());
    }

    [Fact]
    public async Task AtlasReady_makes_the_row_ready_once_and_survives_redelivery()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = await ReadyModelAsync(owner);
        await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: Token(owner));

        var message = ReadyEvent(Guid.Parse(modelId), Guid.Parse(owner));
        await ConsumeAsync<AtlasReadyConsumer, AtlasReady>(message);

        var atlas = await WithDb(async db => await db.ModelAtlases
            .FirstAsync(a => a.model_id == Guid.Parse(modelId)));
        Assert.Equal(AtlasStatus.Ready, atlas.status);
        Assert.Equal(message.GlbKey, atlas.glb_key);
        Assert.Contains("m0.png", atlas.targets);
        Assert.Contains("chartCount", atlas.metrics);

        // A redelivered event is a no-op (idempotency marker), not a second write.
        await ConsumeAsync<AtlasReadyConsumer, AtlasReady>(message);
        var again = await WithDb(async db => await db.ModelAtlases
            .FirstAsync(a => a.model_id == Guid.Parse(modelId)));
        Assert.Equal(atlas.updated_at, again.updated_at);
    }

    [Fact]
    public async Task AtlasFailed_records_the_code_for_the_ui()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = await ReadyModelAsync(owner);
        await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: Token(owner));

        await ConsumeAsync<AtlasFailedConsumer, AtlasFailed>(new AtlasFailed(
            EventId: Guid.NewGuid(),
            CorrelationId: Guid.NewGuid(),
            OccurredAt: DateTimeOffset.UtcNow,
            SchemaVersion: 1,
            ModelId: Guid.Parse(modelId),
            OwnerId: Guid.Parse(owner),
            AtlasVersion: 1,
            Code: "atlas_unsupported_feature",
            Reason: "Морф-таргеты не поддерживаются."));

        var atlas = await WithDb(async db => await db.ModelAtlases
            .FirstAsync(a => a.model_id == Guid.Parse(modelId)));
        Assert.Equal(AtlasStatus.Failed, atlas.status);
        Assert.Equal("atlas_unsupported_feature", atlas.failure_code);
        Assert.Equal("Морф-таргеты не поддерживаются.", atlas.failure_reason);
    }

    [Fact]
    public async Task Deleting_a_model_removes_the_atlas_row_and_its_objects()
    {
        var owner = Guid.NewGuid().ToString("D");
        var token = Token(owner);
        var modelId = await ReadyModelAsync(owner);
        await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{modelId}/atlas", jwtToken: token);
        await ConsumeAsync<AtlasReadyConsumer, AtlasReady>(
            ReadyEvent(Guid.Parse(modelId), Guid.Parse(owner)));

        var atlas = await WithDb(async db => await db.ModelAtlases
            .FirstAsync(a => a.model_id == Guid.Parse(modelId)));
        foreach (var key in new[] { atlas.glb_key!, AtlasTargetKey(atlas) })
        {
            await PutObjectAsync(key);
            Assert.True(await ObjectExistsAsync(key), key);
        }

        var deleted = await ApiHelpers.Send(
            _factory, HttpMethod.Delete, $"/api/models/{modelId}", jwtToken: token);
        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);

        var remaining = await WithDb(async db => await db.ModelAtlases
            .CountAsync(a => a.model_id == Guid.Parse(modelId)));
        Assert.Equal(0, remaining);
        Assert.False(await ObjectExistsAsync(atlas.glb_key!));
        Assert.False(await ObjectExistsAsync(AtlasTargetKey(atlas)));
    }

    // ---------------------------------------------------------------------

    private static AtlasReady ReadyEvent(Guid modelId, Guid ownerId) => new(
        EventId: Guid.NewGuid(),
        CorrelationId: Guid.NewGuid(),
        OccurredAt: DateTimeOffset.UtcNow,
        SchemaVersion: 1,
        ModelId: modelId,
        OwnerId: ownerId,
        AtlasVersion: 1,
        GlbKey: $"{ownerId}/{modelId}/processed/atlas/model.glb",
        Targets:
        [
            new AtlasTarget(
                0,
                $"{ownerId}/{modelId}/textures/atlas/m0.png",
                1024,
                1024,
                4096),
        ],
        Metrics: new ThreePaint.Contracts.Events.AtlasMetrics(12, 0.62, 4, 120.5, 300.0));

    private static string AtlasTargetKey(ModelAtlas atlas)
    {
        var targets = JsonSerializer.Deserialize<List<AtlasTextureTarget>>(
            atlas.targets!, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        return targets[0].textureKey;
    }

    private async Task<T> WithDb<T>(Func<AppDbContext, Task<T>> action)
    {
        using var scope = _factory.Services.CreateScope();
        return await action(scope.ServiceProvider.GetRequiredService<AppDbContext>());
    }

    private Task ConsumeAsync<TConsumer, TMessage>(TMessage message) =>
        message switch
        {
            AtlasReady ready => UsingConsumer<AtlasReadyConsumer>(
                consumer => consumer.HandleAsync(ready, CancellationToken.None)),
            AtlasFailed failed => UsingConsumer<AtlasFailedConsumer>(
                consumer => consumer.HandleAsync(failed, CancellationToken.None)),
            _ => throw new ArgumentOutOfRangeException(nameof(message)),
        };

    private async Task UsingConsumer<TConsumer>(Func<TConsumer, Task> action)
        where TConsumer : notnull
    {
        using var scope = _factory.Services.CreateScope();
        await action(scope.ServiceProvider.GetRequiredService<TConsumer>());
    }

    private string Token(string sub) => TestTokens.MakeRs256(_key, Kid, sub: sub, login: "atlas");

    private async Task PutObjectAsync(string key)
    {
        var path = Path.Combine(Path.GetTempPath(), $"atlas-{Guid.NewGuid():N}.bin");
        await File.WriteAllBytesAsync(path, [1, 2, 3, 4]);
        await _s3.PutObjectAsync(new PutObjectArgs()
            .WithBucket(ModelsAppFactory.Bucket)
            .WithObject(key)
            .WithFileName(path)
            .WithContentType("application/octet-stream"));
        File.Delete(path);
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

    /// <summary>Creates a Ready model with UVs through the real upload flow.</summary>
    private async Task<string> ReadyModelAsync(string owner)
    {
        var token = Token(owner);
        var create = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/models", body: new Dictionary<string, object?>
        {
            ["name"] = "atlas-cube.glb",
            ["fileName"] = "atlas-cube.glb",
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

        var complete = await ApiHelpers.Send(
            _factory, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        await _factory.Services.GetRequiredService<TestProcessor>().DrainAsync();

        return id;
    }
}
