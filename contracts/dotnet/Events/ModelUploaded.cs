using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Event: an uploaded model file is stored and ready for processing
/// (contracts/events/model-uploaded.schema.json).
/// </summary>
public sealed record ModelUploaded(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] [property: Newtonsoft.Json.JsonProperty("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("objectKey")] [property: Newtonsoft.Json.JsonProperty("objectKey")] string ObjectKey,
    [property: JsonPropertyName("originalFileName")] [property: Newtonsoft.Json.JsonProperty("originalFileName")] string OriginalFileName,
    [property: JsonPropertyName("sizeBytes")] [property: Newtonsoft.Json.JsonProperty("sizeBytes")] long SizeBytes,
    [property: JsonPropertyName("contentType")] [property: Newtonsoft.Json.JsonProperty("contentType")] string ContentType,
    /// <summary>
    /// Optional re-run mode (step 6.5c-3a): "analysis" runs UV analysis only
    /// (no S3 writes, no status change); "full" or null runs normal processing.
    /// </summary>
    [property: JsonPropertyName("reprocess")] [property: Newtonsoft.Json.JsonProperty("reprocess")] string? Reprocess = null);
