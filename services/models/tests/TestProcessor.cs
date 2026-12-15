using System.Collections.Concurrent;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Minio;
using Minio.DataModel.Args;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Test-side stand-in for the Processing worker (step 6.3).
///
/// The Models integration-test stand has no Processing service and no broker,
/// but it must exercise the REAL production path: complete() queues the model
/// (Uploaded → Processing + ModelUploaded in one transaction) and something
/// must answer with ModelProcessed. That "something" is this class: the stand
/// registers <see cref="FakeProcessorPublisher"/> instead of the MassTransit
/// publisher, the test then calls <see cref="DrainAsync"/> to apply the same
/// effects the worker has (artifacts in S3 + statistics + Processing → Ready).
///
/// This replaces the TEMP MODELS_FINALIZE_WITHOUT_PROCESSOR mode removed in
/// 6.3: production code has no synchronous-finalize branch any more.
/// </summary>
public sealed class TestProcessor
{
    /// <summary>A 12-byte GLB header: enough for a real "is it a GLB" check.</summary>
    private static readonly byte[] MinimalGlb = BuildMinimalGlb();

    private static byte[] BuildMinimalGlb()
    {
        var bytes = new byte[12];
        System.Text.Encoding.ASCII.GetBytes("glTF").CopyTo(bytes, 0);
        bytes[4] = 2;
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(8, 4), 12);
        return bytes;
    }

    /// <summary>A 1x1 PNG: enough to have a real preview object in S3.</summary>
    private static readonly byte[] PreviewPng = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==");

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly IMinioClient _s3;
    private readonly ConcurrentQueue<Guid> _pending = new();

    /// <summary>Queued paint rebuilds (model id + texture version).</summary>
    private readonly ConcurrentQueue<(Guid ModelId, int Version)> _pendingTextures = new();

    public TestProcessor(IServiceScopeFactory scopeFactory)
    {
        _scopeFactory = scopeFactory;
        _s3 = new MinioClient()
            .WithEndpoint(ModelsAppFactory.StorageEndpoint)
            .WithCredentials("app", "app")
            .Build();
    }

    /// <summary>Queued by <see cref="FakeProcessorPublisher"/> on every publish.</summary>
    public void Enqueue(Model model) => _pending.Enqueue(model.id);

    /// <summary>Queued by <see cref="FakeProcessorPublisher"/> on every TextureUpdated.</summary>
    public void EnqueueTexture(Guid modelId, int version) => _pendingTextures.Enqueue((modelId, version));

    /// <summary>
    /// Processes every queued model like the real worker would.
    ///
    /// Called once per completed request, which is enough for sequential
    /// tests; concurrent callers (ParallelComplete) can enqueue a model after
    /// another caller's drain already finished, so the tests that race call
    /// <see cref="DrainUntilAsync"/> afterwards. The real worker runs
    /// continuously, so "drain again a moment later" is exactly its behaviour.
    /// </summary>
    public async Task<int> DrainAsync(int vertices = 24, int faces = 12)
    {
        var processed = 0;
        while (_pending.TryDequeue(out var modelId))
        {
            using var scope = _scopeFactory.CreateScope();
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await context.Models.FirstOrDefaultAsync(m => m.id == modelId);
            if (model is null)
            {
                // Deleted before the worker got to it: nothing to apply.
                continue;
            }

            if (model.status == ModelStatus.Uploaded)
            {
                // The fake publisher is called INSIDE complete()'s transaction,
                // so the id can be dequeued before that transaction commits and
                // the row still reads Uploaded. Dropping it here lost the event
                // for good and left the model in Processing (the 5-concurrent-
                // complete test hit this regularly). Put it back and let the
                // next drain — the one DrainUntilAsync polls for — apply it.
                _pending.Enqueue(modelId);
                return processed;
            }

            if (model.status != ModelStatus.Processing)
            {
                continue;
            }

            var previewKey = $"{model.owner_id}/{model.id}/preview/preview.webp";
            await _s3.PutObjectAsync(new PutObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(previewKey)
                .WithStreamData(new MemoryStream(PreviewPng))
                .WithObjectSize(PreviewPng.Length)
                .WithContentType("image/webp"));

            model.glb_object_key = model.original_object_key;
            model.preview_object_key = previewKey;
            model.vertex_count = vertices;
            model.face_count = faces;
            model.bounding_box = "{\"min\":[-0.5,-0.5,-0.5],\"max\":[0.5,0.5,0.5]}";
            model.has_uv = true;
            model.MoveTo(ModelStatus.Ready);
            await context.SaveChangesAsync();
            processed++;
        }

        return processed;
    }

    /// <summary>
    /// Replays the worker's paint effect: the current texture version stays
    /// Applied, the model returns to Ready (its status is Processing while the
    /// rebuild runs) and the processed GLB keeps pointing at the same object —
    /// the real worker overwrites it in place (ADR 0010 §10).
    /// </summary>
    public async Task<int> DrainTexturesAsync()
    {
        var processed = 0;
        while (_pendingTextures.TryDequeue(out var item))
        {
            using var scope = _scopeFactory.CreateScope();
            var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
            var model = await context.Models.FirstOrDefaultAsync(m => m.id == item.ModelId);
            var texture = await context.ModelTextures
                .FirstOrDefaultAsync(t => t.model_id == item.ModelId && t.version == item.Version);
            if (model is null || texture is null)
            {
                continue;
            }

            if (model.status == ModelStatus.Ready)
            {
                // Same publish-before-commit window as DrainAsync: the model is
                // still Ready until complete() commits and moves it to
                // Processing. Re-queue instead of dropping the rebuild.
                _pendingTextures.Enqueue(item);
                return processed;
            }

            if (model.status != ModelStatus.Processing)
            {
                continue;
            }

            // Step 6.5c: the real worker writes per-version artifacts and
            // reports them in ModelProcessed; the stand replays that too, so
            // the versions API has keys to hand out.
            var versionGlbKey = $"{model.owner_id}/{model.id}/processed/v{item.Version}/model.glb";
            var versionPreviewKey = $"{model.owner_id}/{model.id}/preview/v{item.Version}/preview.webp";
            texture.glb_key = versionGlbKey;
            texture.preview_key = versionPreviewKey;
            texture.updated_at = DateTime.UtcNow;
            await _s3.PutObjectAsync(new PutObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(versionGlbKey)
                .WithStreamData(new MemoryStream(MinimalGlb))
                .WithObjectSize(MinimalGlb.Length)
                .WithContentType("model/gltf-binary"));
            await _s3.PutObjectAsync(new PutObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(versionPreviewKey)
                .WithStreamData(new MemoryStream(PreviewPng))
                .WithObjectSize(PreviewPng.Length)
                .WithContentType("image/webp"));

            model.MoveTo(ModelStatus.Ready);
            await context.SaveChangesAsync();
            processed++;
        }

        return processed;
    }

    /// <summary>Reads a model's status from a fresh scope (the extension helper).</summary>
    public async Task<ModelStatus?> StatusOfAsync(AppDbContext context, Guid modelId)
    {
        var model = await context.Models.AsNoTracking().FirstOrDefaultAsync(m => m.id == modelId);
        return model?.status;
    }
}

public static class TestProcessorExtensions
{
    /// <summary>
    /// Drains until the model reaches the expected status or the deadline
    /// passes (a live worker would do the same, just continuously).
    /// Returns the last drained status so the caller can assert on it.
    /// </summary>
    public static async Task<ModelStatus?> DrainUntilAsync(
        this TestProcessor processor, AppDbContext context, Guid modelId,
        ModelStatus expected, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        var status = await processor.StatusOfAsync(context, modelId);
        while (status is not null && status != expected && DateTime.UtcNow < deadline)
        {
            await processor.DrainAsync();
            await Task.Delay(25);
            status = await processor.StatusOfAsync(context, modelId);
        }

        return status;
    }
}

/// <summary>
/// The publisher the stand's DI resolves: records the model for
/// <see cref="TestProcessor"/> instead of publishing to a broker.
/// </summary>
public sealed class FakeProcessorPublisher : IModelEventPublisher
{
    private readonly TestProcessor _processor;

    public FakeProcessorPublisher(TestProcessor processor) => _processor = processor;

    public Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default, string? reprocess = null)
    {
        _processor.Enqueue(model);
        return Task.CompletedTask;
    }

    /// <summary>
    /// Paint slice 1: the real worker rebuilds the GLB with the painted texture,
    /// so the stand replays that effect (see TestProcessor.ApplyTexture).
    /// </summary>
    public Task PublishTextureUpdatedAsync(
        Model model,
        IReadOnlyList<ModelTexture> textures,
        CancellationToken cancellationToken = default)
    {
        _processor.EnqueueTexture(model.id, textures[0].version);
        return Task.CompletedTask;
    }

    /// <summary>
    /// The unwrap is built by the real Processing worker (xatlas + bake). The
    /// stand never fakes a Ready atlas: the tests drive the status transitions
    /// explicitly, so an accidental "atlas is ready" cannot hide a missing
    /// event in production.
    /// </summary>
    public Task PublishAtlasRequestedAsync(
        Model model,
        ModelAtlas atlas,
        int maxAtlasSize,
        int maxTriangles,
        CancellationToken cancellationToken = default) => Task.CompletedTask;
}
