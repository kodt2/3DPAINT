using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// One painted material of a version: which material gets which PNG
/// (step 6.5c-3 — a version may paint several materials, ADR 0010 поправка
/// 6.5c-3). <c>MaterialIndex</c> is the index in the GLB's <c>materials</c>
/// array.
/// </summary>
public sealed record TextureTarget(
    [property: JsonPropertyName("materialIndex")] [property: Newtonsoft.Json.JsonProperty("materialIndex")] int MaterialIndex,
    [property: JsonPropertyName("textureKey")] [property: Newtonsoft.Json.JsonProperty("textureKey")] string TextureKey,
    [property: JsonPropertyName("width")] [property: Newtonsoft.Json.JsonProperty("width")] int Width,
    [property: JsonPropertyName("height")] [property: Newtonsoft.Json.JsonProperty("height")] int Height,
    [property: JsonPropertyName("sizeBytes")] [property: Newtonsoft.Json.JsonProperty("sizeBytes")] long SizeBytes);

/// <summary>
/// Event: a painted texture version became the current one and the GLB must be
/// rebuilt with it (contracts/events/texture-updated.schema.json, ADR 0010 §10).
/// Published by Models through the EF Outbox in the same transaction that makes
/// the version current; consumed by Processing.
/// </summary>
public sealed record TextureUpdated(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("ownerId")] [property: Newtonsoft.Json.JsonProperty("ownerId")] Guid OwnerId,
    [property: JsonPropertyName("targets")] [property: Newtonsoft.Json.JsonProperty("targets")] IReadOnlyList<TextureTarget> Targets,
    [property: JsonPropertyName("version")] [property: Newtonsoft.Json.JsonProperty("version")] int Version,
    [property: JsonPropertyName("kind")] [property: Newtonsoft.Json.JsonProperty("kind")] string Kind,
    [property: JsonPropertyName("sourceGlbKey")] [property: Newtonsoft.Json.JsonProperty("sourceGlbKey")] string? SourceGlbKey = null);
