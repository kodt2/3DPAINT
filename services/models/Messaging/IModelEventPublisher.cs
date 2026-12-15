using ThreePaint.Models.Entities;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Publishes the service's bus events (step 6.1). The abstraction keeps the
/// domain services independent of the transport: production uses MassTransit
/// with the EF Outbox (<see cref="MassTransitModelEventPublisher"/>), the
/// integration tests inject their own implementation instead of a broker.
///
/// Publishing MUST happen inside the same database transaction (and the same
/// SaveChanges) as the status change it announces — that is the Outbox
/// requirement of ADR 0023 §Outbox.
/// </summary>
public interface IModelEventPublisher
{
    /// <summary>Announces that a model is ready for the processing worker.</summary>
    Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default, string? reprocess = null);

    /// <summary>
    /// Announces that a painted texture became the current version of the
    /// model and the GLB must be rebuilt with it (paint slice 1, ADR 0010).
    /// Like <see cref="PublishUploadedAsync"/> it must be published in the same
    /// transaction as the state change (EF Outbox, ADR 0023).
    /// </summary>
    Task PublishTextureUpdatedAsync(
        Model model,
        IReadOnlyList<ModelTexture> textures,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Asks Processing to build the temporary drawing unwrap of the model
    /// (step 6.5d-4a, ADR 0027). Must be published in the same transaction as
    /// the <see cref="ModelAtlas"/> row (EF Outbox, ADR 0023).
    /// </summary>
    Task PublishAtlasRequestedAsync(
        Model model,
        ModelAtlas atlas,
        int maxAtlasSize,
        int maxTriangles,
        CancellationToken cancellationToken = default);
}
