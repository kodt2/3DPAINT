using ThreePaint.Contracts.Events;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Builds the bus events from entities. The shapes are the contracts in
/// <c>contracts/events/*.schema.json</c> (see <c>contracts/dotnet</c>);
/// nothing else may be published (ADR 0023).
/// </summary>
public static class EventFactory
{
    /// <summary>
    /// The ModelUploaded event for a model that just became Processing
    /// (published in the same transaction as the status change, ADR 0023
    /// §Outbox).
    /// </summary>
    public static ModelUploaded Uploaded(Model model, Guid correlationId, string? reprocess = null) => new(
        EventId: Guid.NewGuid(),
        CorrelationId: correlationId,
        OccurredAt: DateTimeOffset.UtcNow,
        SchemaVersion: MessagingOptions.SchemaVersion,
        ModelId: model.id,
        OwnerId: ParseOwner(model),
        ObjectKey: model.original_object_key,
        OriginalFileName: model.original_file_name,
        SizeBytes: model.size_bytes,
        ContentType: model.content_type,
        Reprocess: reprocess);

    /// <summary>
    /// The TextureUpdated event for a texture version that just became the
    /// current paint (paint slice 1, ADR 0010 §10). The rebuild always starts
    /// from the model's original GLB: the painted texture is a separate object,
    /// so repeated paints never stack edits on previous results.
    /// </summary>
    public static TextureUpdated TextureUpdated(
        Model model, IReadOnlyList<ModelTexture> textures, Guid correlationId)
    {
        var first = textures[0];
        return new TextureUpdated(
            EventId: Guid.NewGuid(),
            CorrelationId: correlationId,
            OccurredAt: DateTimeOffset.UtcNow,
            SchemaVersion: MessagingOptions.SchemaVersion,
            ModelId: model.id,
            OwnerId: ParseOwner(model),
            Targets: textures
                .OrderBy(t => t.material_index)
                .Select(t => new TextureTarget(t.material_index, t.object_key, t.width, t.height, t.size_bytes))
                .ToList(),
            Version: first.version,
            Kind: first.kind,
            SourceGlbKey: model.original_object_key);
    }

    /// <summary>
    /// The AtlasRequested event for a model whose temporary unwrap was just
    /// queued (step 6.5d-4a, ADR 0027). The unwrap is always built from the
    /// ORIGINAL upload, never from a processed/painted result: the baked
    /// atlases must sample the untouched texture.
    /// </summary>
    public static AtlasRequested AtlasRequested(
        Model model, ModelAtlas atlas, int maxAtlasSize, int maxTriangles, Guid correlationId) => new(
        EventId: Guid.NewGuid(),
        CorrelationId: correlationId,
        OccurredAt: DateTimeOffset.UtcNow,
        SchemaVersion: MessagingOptions.SchemaVersion,
        ModelId: model.id,
        OwnerId: ParseOwner(model),
        SourceGlbKey: model.original_object_key,
        AtlasVersion: atlas.atlas_version,
        MaxAtlasSize: maxAtlasSize,
        MaxTriangles: maxTriangles);

    /// <summary>
    /// The owner id is a GUID for every model created by the presigned flow
    /// (the Auth <c>sub</c>). Legacy rows carry numeric-string owners
    /// (orphaned since 4.3b) and can never reach this path — they are Ready.
    /// A violation means the record is inconsistent, so it is a hard error
    /// (the caller turns it into a Failed model + 500).
    /// </summary>
    private static Guid ParseOwner(Model model) =>
        Guid.TryParse(model.owner_id, out var ownerId)
            ? ownerId
            : throw new InvalidOperationException(
                $"Model {model.id} has a non-GUID owner id; the ModelUploaded contract requires a uuid ownerId.");
}
