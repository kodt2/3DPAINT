using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Event: model processing failed (contracts/events/model-processing-failed.schema.json).
/// </summary>
public sealed record ModelProcessingFailed(
    [property: JsonPropertyName("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] Guid ModelId,
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("reason")] string Reason);
