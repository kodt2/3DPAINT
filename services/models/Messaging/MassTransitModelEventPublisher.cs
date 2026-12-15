using ThreePaint.Models.Entities;
using MassTransit;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// MassTransit implementation (ADR 0004, ADR 0023). With the bus Outbox
/// enabled the publish is buffered and written to the Outbox tables by the
/// SaveChanges of the surrounding transaction — the dispatcher delivers it
/// after the commit, so the event cannot be lost and cannot be published for
/// a domain change that never committed.
/// </summary>
public sealed class MassTransitModelEventPublisher : IModelEventPublisher
{
    private readonly IPublishEndpoint _publishEndpoint;

    public MassTransitModelEventPublisher(IPublishEndpoint publishEndpoint)
    {
        _publishEndpoint = publishEndpoint;
    }

    public Task PublishUploadedAsync(
        Model model,
        CancellationToken cancellationToken = default,
        string? reprocess = null) =>
        _publishEndpoint.Publish(
            EventFactory.Uploaded(model, Guid.NewGuid(), reprocess), cancellationToken);

    public Task PublishTextureUpdatedAsync(
        Model model,
        IReadOnlyList<ModelTexture> textures,
        CancellationToken cancellationToken = default) =>
        _publishEndpoint.Publish(
            EventFactory.TextureUpdated(model, textures, Guid.NewGuid()), cancellationToken);

    public Task PublishAtlasRequestedAsync(
        Model model,
        ModelAtlas atlas,
        int maxAtlasSize,
        int maxTriangles,
        CancellationToken cancellationToken = default) =>
        _publishEndpoint.Publish(
            EventFactory.AtlasRequested(model, atlas, maxAtlasSize, maxTriangles, Guid.NewGuid()),
            cancellationToken);
}
