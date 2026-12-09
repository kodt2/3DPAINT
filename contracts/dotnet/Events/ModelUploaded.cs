using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Event: an uploaded model file is stored and ready for processing
/// (contracts/events/model-uploaded.schema.json).
/// </summary>
public sealed record ModelUploaded(
    [property: JsonPropertyName("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("objectKey")] string ObjectKey,
    [property: JsonPropertyName("originalFileName")] string OriginalFileName,
    [property: JsonPropertyName("sizeBytes")] long SizeBytes,
    [property: JsonPropertyName("contentType")] string ContentType);
