using MassTransit;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Services;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Quiet UV re-analysis and paint-preservation guards (step 6.5c-3a).
/// </summary>
public sealed class ReanalyzeTests : IAsyncLifetime
{
    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;

    public ReanalyzeTests()
    {
        var key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(key, "reanalyze-key-1"));
        _factory = new ModelsAppFactory(_jwks.Url);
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

    [Theory]
    [InlineData("1", true)]
    [InlineData("true", true)]
    [InlineData("TRUE", true)]
    [InlineData("yes", true)]
    [InlineData("on", true)]
    [InlineData("0", false)]
    [InlineData("false", false)]
    [InlineData("no", false)]
    [InlineData("off", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    [InlineData("maybe", null)]
    [InlineData("2", null)]
    public void ParseBoolFlag_AcceptsCommonValues_AndRejectsGarbage(string? raw, bool? expected)
    {
        Assert.Equal(expected, ReanalyzeModelsPass.ParseBoolFlag(raw));
    }

    [Fact]
    public async Task AnalysisEvent_UpdatesOnlyUvFields_WithoutChangingStatusOrGlbKeys()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = Guid.NewGuid();
        var activeGlb = $"{owner}/{modelId}/processed/model.glb";
        var activePreview = $"{owner}/{modelId}/preview/preview.webp";

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Models.Add(new Model
            {
                id = modelId,
                owner_id = owner,
                name = "mario.glb",
                original_file_name = "mario.glb",
                original_object_key = $"{owner}/{modelId}/original/mario.glb",
                glb_object_key = activeGlb,
                preview_object_key = activePreview,
                content_type = "model/gltf-binary",
                size_bytes = 1234,
                vertex_count = 2054,
                face_count = 3122,
                status = ModelStatus.Ready,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            });
            await db.SaveChangesAsync();

            var consumer = new ModelProcessedConsumer(
                db,
                scope.ServiceProvider.GetRequiredService<IFileStorageService>(),
                NullLogger<ModelProcessedConsumer>.Instance);

            var msg = new ModelProcessed(
                EventId: Guid.NewGuid(),
                CorrelationId: Guid.NewGuid(),
                OccurredAt: DateTimeOffset.UtcNow,
                SchemaVersion: 1,
                ModelId: modelId,
                GlbKey: $"{owner}/{modelId}/processed/other.glb",
                PreviewKey: $"{owner}/{modelId}/preview/other.webp",
                VertexCount: 0,
                FaceCount: 0,
                BoundingBox: new BoundingBox([0, 0, 0], [0, 0, 0]),
                HasUv: true,
                UvOutOfRange: 0.9923,
                UvOverlapRatio: 1.261,
                UvTiled: true,
                UvOverlap: false,
                UvOverlapLevel: "none",
                Reprocess: "analysis");

            await consumer.Consume(FakeContext(msg));
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await db.Models.AsNoTracking().SingleAsync(m => m.id == modelId);
            Assert.Equal(ModelStatus.Ready, model.status);
            Assert.Equal(activeGlb, model.glb_object_key);
            Assert.Equal(activePreview, model.preview_object_key);
            Assert.Equal(2054, model.vertex_count);
            Assert.Equal(3122, model.face_count);
            Assert.True(model.has_uv);
            Assert.True(model.uv_tiled);
            Assert.False(model.uv_overlap);
            Assert.Equal("none", model.uv_overlap_level);
            Assert.Equal(0.9923, model.uv_out_of_range);
            Assert.Equal(1.261, model.uv_overlap_ratio);
        }
    }

    [Fact]
    public async Task FullModelProcessed_DoesNotOverwriteActivePaintedGlb()
    {
        var owner = Guid.NewGuid().ToString("D");
        var modelId = Guid.NewGuid();
        var paintedGlb = $"{owner}/{modelId}/processed/v1/model.glb";
        var paintedPreview = $"{owner}/{modelId}/preview/v1/preview.webp";

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            db.Models.Add(new Model
            {
                id = modelId,
                owner_id = owner,
                name = "painted.glb",
                original_file_name = "painted.glb",
                original_object_key = $"{owner}/{modelId}/original/painted.glb",
                glb_object_key = paintedGlb,
                preview_object_key = paintedPreview,
                content_type = "model/gltf-binary",
                size_bytes = 2000,
                status = ModelStatus.Processing,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            });
            db.ModelTextures.Add(new ModelTexture
            {
                id = Guid.NewGuid(),
                model_id = modelId,
                version = 1,
                material_index = 0,
                kind = "baseColor",
                status = TextureStatus.Applied,
                object_key = $"{owner}/{modelId}/textures/v1/m0.png",
                glb_key = paintedGlb,
                preview_key = paintedPreview,
                width = 1024,
                height = 1024,
                size_bytes = 1234,
                created_at = DateTime.UtcNow,
                updated_at = DateTime.UtcNow,
            });
            await db.SaveChangesAsync();

            var consumer = new ModelProcessedConsumer(
                db,
                scope.ServiceProvider.GetRequiredService<IFileStorageService>(),
                NullLogger<ModelProcessedConsumer>.Instance);

            // Re-processing the original (no Version field) arrives.
            var msg = new ModelProcessed(
                EventId: Guid.NewGuid(),
                CorrelationId: Guid.NewGuid(),
                OccurredAt: DateTimeOffset.UtcNow,
                SchemaVersion: 1,
                ModelId: modelId,
                GlbKey: $"{owner}/{modelId}/processed/model.glb",
                PreviewKey: $"{owner}/{modelId}/preview/preview.webp",
                VertexCount: 100,
                FaceCount: 50,
                BoundingBox: new BoundingBox([-1, -1, -1], [1, 1, 1]),
                HasUv: true,
                UvOutOfRange: 0.2,
                UvOverlapRatio: 1.1,
                UvTiled: true,
                UvOverlap: false,
                UvOverlapLevel: "none",
                Reprocess: "full");

            await consumer.Consume(FakeContext(msg));
        }

        using (var scope = _factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await db.Models.AsNoTracking().SingleAsync(m => m.id == modelId);
            Assert.Equal(ModelStatus.Ready, model.status);
            Assert.Equal(paintedGlb, model.glb_object_key);
            Assert.Equal(paintedPreview, model.preview_object_key);
            Assert.True(model.uv_tiled);
        }
    }

    private static ConsumeContext<T> FakeContext<T>(T message) where T : class
    {
        var proxy = System.Reflection.DispatchProxy.Create<ConsumeContext<T>, ConsumeContextProxy<T>>();
        ((ConsumeContextProxy<T>)(object)proxy).Message = message;
        return proxy;
    }

    public class ConsumeContextProxy<T> : System.Reflection.DispatchProxy where T : class
    {
        public T Message { get; set; } = default!;

        protected override object? Invoke(System.Reflection.MethodInfo? targetMethod, object?[]? args) =>
            targetMethod?.Name switch
            {
                "get_Message" => Message,
                "get_CancellationToken" => CancellationToken.None,
                _ => throw new NotImplementedException(targetMethod?.Name),
            };
    }
}
