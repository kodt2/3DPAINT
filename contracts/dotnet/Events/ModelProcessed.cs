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
    [property: JsonPropertyName("versionPreviewKey")] [property: Newtonsoft.Json.JsonProperty("versionPreviewKey")] string? VersionPreviewKey = null,
    /// <summary>
    /// UV analysis of the source model (step 6.5c-3, ADR 0010 поправка 6.5c-3):
    /// tiling/overlapping unwraps make a stroke appear in several places, which
    /// is a property of the model, not a brush bug. Optional — old events and
    /// models processed before this step have no values.
    /// </summary>
    [property: JsonPropertyName("uvOutOfRange")] [property: Newtonsoft.Json.JsonProperty("uvOutOfRange")] double? UvOutOfRange = null,
    [property: JsonPropertyName("uvOverlapRatio")] [property: Newtonsoft.Json.JsonProperty("uvOverlapRatio")] double? UvOverlapRatio = null,
    [property: JsonPropertyName("uvTiled")] [property: Newtonsoft.Json.JsonProperty("uvTiled")] bool? UvTiled = null,
    [property: JsonPropertyName("uvOverlap")] [property: Newtonsoft.Json.JsonProperty("uvOverlap")] bool? UvOverlap = null,
    /// <summary>
    /// "none" | "symmetric" | "strong" — the warning level the UI shows. It is
    /// computed in Processing, so the thresholds stay in one place.
    /// </summary>
    [property: JsonPropertyName("uvOverlapLevel")] [property: Newtonsoft.Json.JsonProperty("uvOverlapLevel")] string? UvOverlapLevel = null,
    /// <summary>
    /// Echo of ModelUploaded.reprocess (step 6.5c-3a). When "analysis",
    /// Models updates only UV fields without changing status or GLB/preview keys.
    /// </summary>
    [property: JsonPropertyName("reprocess")] [property: Newtonsoft.Json.JsonProperty("reprocess")] string? Reprocess = null);
