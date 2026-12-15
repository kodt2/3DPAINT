using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>One material's baked atlas (contracts/events/atlas-ready.schema.json).</summary>
public sealed record AtlasTarget(
    [property: JsonPropertyName("materialIndex")] [property: Newtonsoft.Json.JsonProperty("materialIndex")] int MaterialIndex,
    [property: JsonPropertyName("textureKey")] [property: Newtonsoft.Json.JsonProperty("textureKey")] string TextureKey,
    [property: JsonPropertyName("width")] [property: Newtonsoft.Json.JsonProperty("width")] int Width,
    [property: JsonPropertyName("height")] [property: Newtonsoft.Json.JsonProperty("height")] int Height,
    [property: JsonPropertyName("sizeBytes")] [property: Newtonsoft.Json.JsonProperty("sizeBytes")] long SizeBytes);

/// <summary>Numbers the UI shows and the docs quote (ADR 0027 §2.3).</summary>
public sealed record AtlasMetrics(
    [property: JsonPropertyName("chartCount")] [property: Newtonsoft.Json.JsonProperty("chartCount")] int ChartCount,
    [property: JsonPropertyName("fillRatio")] [property: Newtonsoft.Json.JsonProperty("fillRatio")] double FillRatio,
    [property: JsonPropertyName("triangleCount")] [property: Newtonsoft.Json.JsonProperty("triangleCount")] int TriangleCount,
    [property: JsonPropertyName("bakeMs")] [property: Newtonsoft.Json.JsonProperty("bakeMs")] double BakeMs,
    [property: JsonPropertyName("totalMs")] [property: Newtonsoft.Json.JsonProperty("totalMs")] double TotalMs);

/// <summary>
/// Event: the temporary drawing unwrap and its baked baseColor atlases are
/// stored (contracts/events/atlas-ready.schema.json, ADR 0027). Published by
/// Processing; consumed by Models, which moves the <c>ModelAtlas</c> row
/// Pending → Ready in one transaction with the idempotency marker.
/// </summary>
public sealed record AtlasReady(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] [property: Newtonsoft.Json.JsonProperty("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("atlasVersion")] [property: Newtonsoft.Json.JsonProperty("atlasVersion")] int AtlasVersion,
    [property: JsonPropertyName("glbKey")] [property: Newtonsoft.Json.JsonProperty("glbKey")] string GlbKey,
    [property: JsonPropertyName("targets")] [property: Newtonsoft.Json.JsonProperty("targets")] IReadOnlyList<AtlasTarget> Targets,
    [property: JsonPropertyName("metrics")] [property: Newtonsoft.Json.JsonProperty("metrics")] AtlasMetrics Metrics);
