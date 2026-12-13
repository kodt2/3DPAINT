using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Bounding box of a model: "min"/"max" coordinate arrays
/// (contracts/events/model-processed.schema.json).
/// </summary>
public sealed record BoundingBox(
    [property: JsonPropertyName("min")] [property: Newtonsoft.Json.JsonProperty("min")] double[] Min,
    [property: JsonPropertyName("max")] [property: Newtonsoft.Json.JsonProperty("max")] double[] Max);

/// <summary>
/// Event: the model was processed successfully (GLB and preview generated)
/// (contracts/events/model-processed.schema.json).
/// </summary>
public sealed record ModelProcessed(
    [property: JsonPropertyName("eventId")] [property: Newtonsoft.Json.JsonProperty("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] [property: Newtonsoft.Json.JsonProperty("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] [property: Newtonsoft.Json.JsonProperty("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] [property: Newtonsoft.Json.JsonProperty("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] [property: Newtonsoft.Json.JsonProperty("modelId")] Guid ModelId,
    [property: JsonPropertyName("glbKey")] [property: Newtonsoft.Json.JsonProperty("glbKey")] string GlbKey,
    [property: JsonPropertyName("previewKey")] [property: Newtonsoft.Json.JsonProperty("previewKey")] string PreviewKey,
    [property: JsonPropertyName("vertexCount")] [property: Newtonsoft.Json.JsonProperty("vertexCount")] int VertexCount,
    [property: JsonPropertyName("faceCount")] [property: Newtonsoft.Json.JsonProperty("faceCount")] int FaceCount,
    [property: JsonPropertyName("boundingBox")] [property: Newtonsoft.Json.JsonProperty("boundingBox")] BoundingBox BoundingBox,
    [property: JsonPropertyName("hasUv")] [property: Newtonsoft.Json.JsonProperty("hasUv")] bool? HasUv = null,
    /// <summary>
    /// Paint rebuild of a texture version (step 6.5c): the version number and
    /// its immutable per-version artifacts. Optional — the first processing of
    /// an upload has no version.
    /// </summary>
    [property: JsonPropertyName("version")] [property: Newtonsoft.Json.JsonProperty("version")] int? Version = null,
    [property: JsonPropertyName("versionGlbKey")] [property: Newtonsoft.Json.JsonProperty("versionGlbKey")] string? VersionGlbKey = null,
    [property: JsonPropertyName("versionPreviewKey")] [property: Newtonsoft.Json.JsonProperty("versionPreviewKey")] string? VersionPreviewKey = null);
