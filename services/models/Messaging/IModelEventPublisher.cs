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
    Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default);
}
