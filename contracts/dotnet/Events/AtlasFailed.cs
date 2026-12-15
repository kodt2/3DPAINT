using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Event: the temporary drawing unwrap could not be built (contracts/events/
/// atlas-failed.schema.json, ADR 0027). Published by Processing; consumed by
/// Models, which moves the <c>ModelAtlas</c> row Pending → Failed with the code
/// the SPA explains to the owner.
/// </summary>
public sealed record AtlasFailed(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] [property: Newtonsoft.Json.JsonProperty("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("atlasVersion")] [property: Newtonsoft.Json.JsonProperty("atlasVersion")] int AtlasVersion,
    [property: JsonPropertyName("code")] [property: Newtonsoft.Json.JsonProperty("code")] string Code,
    [property: JsonPropertyName("reason")] [property: Newtonsoft.Json.JsonProperty("reason")] string Reason);
