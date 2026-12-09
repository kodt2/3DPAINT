using ThreePaint.Contracts.Events;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Builds the bus events from entities. The shapes are the contracts in
/// <c>contracts/events/*.schema.json</c> (see <c>contracts/dotnet</c>);
/// nothing else may be published (ADR 0023).
/// </summary>
public static class EventFactory
{
    /// <summary>
    /// The ModelUploaded event for a model that just became Processing
    /// (published in the same transaction as the status change, ADR 0023
    /// §Outbox).
    /// </summary>
    public static ModelUploaded Uploaded(Model model, Guid correlationId) => new(
        EventId: Guid.NewGuid(),
        CorrelationId: correlationId,
        OccurredAt: DateTimeOffset.UtcNow,
        SchemaVersion: MessagingOptions.SchemaVersion,
        ModelId: model.id,
        OwnerId: ParseOwner(model),
        ObjectKey: model.original_object_key,
        OriginalFileName: model.original_file_name,
        SizeBytes: model.size_bytes,
        ContentType: model.content_type);

    /// <summary>
    /// The owner id is a GUID for every model created by the presigned flow
    /// (the Auth <c>sub</c>). Legacy rows carry numeric-string owners
    /// (orphaned since 4.3b) and can never reach this path — they are Ready.
    /// A violation means the record is inconsistent, so it is a hard error
    /// (the caller turns it into a Failed model + 500).
    /// </summary>
    private static Guid ParseOwner(Model model) =>
        Guid.TryParse(model.owner_id, out var ownerId)
            ? ownerId
            : throw new InvalidOperationException(
                $"Model {model.id} has a non-GUID owner id; the ModelUploaded contract requires a uuid ownerId.");
}
