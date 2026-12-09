using System.Text.Json.Serialization;

namespace ThreePaint.Contracts.Events;

/// <summary>
/// Bounding box of a model: "min"/"max" coordinate arrays
/// (contracts/events/model-processed.schema.json).
/// </summary>
public sealed record BoundingBox(
    [property: JsonPropertyName("min")] double[] Min,
    [property: JsonPropertyName("max")] double[] Max);

/// <summary>
/// Event: the model was processed successfully (GLB and preview generated)
/// (contracts/events/model-processed.schema.json).
/// </summary>
public sealed record ModelProcessed(
    [property: JsonPropertyName("eventId")] Guid EventId,
    [property: JsonPropertyName("correlationId")] Guid CorrelationId,
    [property: JsonPropertyName("occurredAt")] DateTimeOffset OccurredAt,
    [property: JsonPropertyName("schemaVersion")] int SchemaVersion,
    [property: JsonPropertyName("modelId")] Guid ModelId,
    [property: JsonPropertyName("glbKey")] string GlbKey,
    [property: JsonPropertyName("previewKey")] string PreviewKey,
    [property: JsonPropertyName("vertexCount")] int VertexCount,
    [property: JsonPropertyName("faceCount")] int FaceCount,
    [property: JsonPropertyName("boundingBox")] BoundingBox BoundingBox);
