using Microsoft.EntityFrameworkCore;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;

namespace ThreePaint.Models.Services;

/// <summary>
/// One-shot pass behind <c>make reanalyze-models</c> (step 6.5c-3 / 6.5c-3a).
///
/// Default mode is quiet (<c>"analysis"</c>): Processing downloads the original,
/// computes UV metrics/levels and publishes <c>ModelProcessed</c> with
/// <c>reprocess="analysis"</c>. Model status, processed/model.glb,
/// processed/v{N}/* and previews are NEVER touched.
///
/// Full mode (<c>REANALYZE_MODELS_MODE=full</c> or <c>--full</c>) re-queues
/// unpainted Ready models as <c>ModelUploaded(reprocess:"full")</c> and painted
/// models (with Applied textures) as <c>TextureUpdated</c> of their latest
/// Applied version, so active paint is never overwritten by the original.
/// </summary>
public static class ReanalyzeModelsPass
{
    public const string ModeAnalysis = "analysis";
    public const string ModeFull = "full";

    /// <summary>
    /// Parses boolean env flags accepting 1/true/yes/on and 0/false/no/off.
    /// Returns null for invalid non-empty values so the caller can exit 2.
    /// </summary>
    public static bool? ParseBoolFlag(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        return raw.Trim().ToLowerInvariant() switch
        {
            "1" or "true" or "yes" or "on" => true,
            "0" or "false" or "no" or "off" => false,
            _ => null,
        };
    }

    public static async Task<int> RunAsync(
        IServiceProvider services,
        string mode = ModeAnalysis,
        CancellationToken cancellationToken = default)
    {
        var normalizedMode = string.Equals(mode, ModeFull, StringComparison.OrdinalIgnoreCase)
            ? ModeFull
            : ModeAnalysis;

        using var scope = services.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var publisher = scope.ServiceProvider.GetRequiredService<IModelEventPublisher>();
        var logger = scope.ServiceProvider.GetRequiredService<ILoggerFactory>()
            .CreateLogger(nameof(ReanalyzeModelsPass));

        var models = await context.Models
            .Where(m => m.status == Domain.ModelStatus.Ready)
            .OrderBy(m => m.created_at)
            .ToListAsync(cancellationToken);

        var paintRequeued = 0;
        var uploadRequeued = 0;

        foreach (var model in models)
        {
            if (normalizedMode == ModeFull)
            {
                var applied = await context.ModelTextures
                    .Where(t => t.model_id == model.id && t.status == TextureStatus.Applied)
                    .OrderByDescending(t => t.version)
                    .ThenBy(t => t.material_index)
                    .ToListAsync(cancellationToken);
                if (applied.Count > 0)
                {
                    var latestVersion = applied[0].version;
                    var latestRows = applied.Where(t => t.version == latestVersion).ToList();
                    await publisher.PublishTextureUpdatedAsync(model, latestRows, cancellationToken);
                    model.MoveTo(Domain.ModelStatus.Processing);
                    await context.SaveChangesAsync(cancellationToken);
                    paintRequeued++;
                    continue;
                }

                await publisher.PublishUploadedAsync(model, cancellationToken, reprocess: ModeFull);
                model.MoveTo(Domain.ModelStatus.Processing);
                await context.SaveChangesAsync(cancellationToken);
                uploadRequeued++;
            }
            else
            {
                await publisher.PublishUploadedAsync(model, cancellationToken, reprocess: ModeAnalysis);
                await context.SaveChangesAsync(cancellationToken);
                uploadRequeued++;
            }
        }

        logger.LogInformation(
            ">>> [REANALYZE] Mode={Mode}: queued {UploadCount} model event(s) and {PaintCount} paint rebuild(s) ({Total} Ready model(s))",
            normalizedMode, uploadRequeued, paintRequeued, models.Count);
        Console.WriteLine(
            $"reanalyze-models ({normalizedMode}): queued {models.Count} model(s) (analysis/full={uploadRequeued}, paint={paintRequeued})");
        return models.Count;
    }
}
