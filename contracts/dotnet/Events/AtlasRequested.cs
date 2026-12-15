using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Event: build the temporary drawing unwrap of a model (contracts/events/
/// atlas-requested.schema.json, ADR 0027). Published by Models through the EF
/// Outbox together with the <c>ModelAtlas</c> row (status Pending); consumed by
/// Processing.
///
/// <para>
/// The unwrap is built ONCE per (model, <see cref="AtlasVersion"/>) and stored:
/// every later paint version references the same atlas, so rollback, undo and
/// comparisons stay coherent.
/// </para>
/// </summary>
public sealed record AtlasRequested(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] [property: Newtonsoft.Json.JsonProperty("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("sourceGlbKey")] [property: Newtonsoft.Json.JsonProperty("sourceGlbKey")] string SourceGlbKey,
    [property: JsonPropertyName("atlasVersion")] [property: Newtonsoft.Json.JsonProperty("atlasVersion")] int AtlasVersion,
    [property: JsonPropertyName("maxAtlasSize")] [property: Newtonsoft.Json.JsonProperty("maxAtlasSize")] int? MaxAtlasSize = null,
    [property: JsonPropertyName("maxTriangles")] [property: Newtonsoft.Json.JsonProperty("maxTriangles")] int? MaxTriangles = null);
