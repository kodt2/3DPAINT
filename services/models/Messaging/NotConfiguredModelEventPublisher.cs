using ThreePaint.Models.Entities;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Registered when the service runs WITHOUT messaging
/// (MODELS_FINALIZE_WITHOUT_PROCESSOR=true — the Models integration-test
/// stand and the temporary 6.1 compatibility mode). Any attempt to publish is
/// a programming error: production always registers
/// <see cref="MassTransitModelEventPublisher"/>, and the tests inject their
/// own fake instead of reaching this type.
/// </summary>
public sealed class NotConfiguredModelEventPublisher : IModelEventPublisher
{
    public Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default) =>
        throw new InvalidOperationException(
            "Messaging is not configured (MODELS_FINALIZE_WITHOUT_PROCESSOR=true); " +
            "no ModelUploaded event can be published.");
}
