using Microsoft.EntityFrameworkCore;
using ThreePaint.Models.Messaging;

namespace ThreePaint.Models.Services;

/// <summary>
/// One-shot pass behind <c>make reanalyze-models</c> (step 6.5c-3, ADR 0010
/// поправка 6.5c-3).
///
/// Models processed before this step have no UV analysis, so the paint panel
/// cannot warn about a tiling/overlapping unwrap. Re-uploading the file would be
/// wrong (the user's original is the source of truth and a re-upload is
/// impossible to automate), so the pass re-publishes the EXISTING
/// <c>ModelUploaded</c> contract for every Ready model: Processing downloads the
/// original object from storage, analyses it and reports
/// <c>ModelProcessed.uvTiled/uvOverlap</c> like it does for a fresh upload. No
/// new event, no new endpoint, no user action.
/// </summary>
public static class ReanalyzeModelsPass
{
    public static async Task RunAsync(IServiceProvider services, CancellationToken cancellationToken = default)
    {
        using var scope = services.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var publisher = scope.ServiceProvider.GetRequiredService<IModelEventPublisher>();
        var logger = scope.ServiceProvider.GetRequiredService<ILoggerFactory>()
            .CreateLogger(nameof(ReanalyzeModelsPass));

        var models = await context.Models
            .Where(m => m.status == Domain.ModelStatus.Ready)
            .OrderBy(m => m.created_at)
            .ToListAsync(cancellationToken);

        foreach (var model in models)
        {
            await publisher.PublishUploadedAsync(model, cancellationToken);
        }

        logger.LogInformation(
            ">>> [REANALYZE] Re-queued {Count} Ready model(s) for UV analysis", models.Count);
        Console.WriteLine($"reanalyze-models: re-queued {models.Count} model(s)");
    }
}
