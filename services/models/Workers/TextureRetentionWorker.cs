using Microsoft.Extensions.DependencyInjection;

namespace ThreePaint.Models.Workers;

/// <summary>
/// Hourly retention tick for painted textures (ADR 0010 §11): expired Pending
/// uploads and Superseded versions beyond the keep limit. Hourly, like the
/// Pending-model cleanup — painting is rare compared to reads, so a
/// minute-level timer would only add load.
/// </summary>
public sealed class TextureRetentionWorker : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromHours(1);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<TextureRetentionWorker> _logger;

    public TextureRetentionWorker(
        IServiceScopeFactory scopeFactory,
        ILogger<TextureRetentionWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // First pass shortly after start (not immediately): a restart loop must
        // not turn into a cleanup storm.
        await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken);

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                using var scope = _scopeFactory.CreateScope();
                var service = scope.ServiceProvider.GetRequiredService<TextureRetentionService>();
                await service.SweepPendingAsync(stoppingToken);
                await service.PruneSupersededAsync(stoppingToken);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, ">>> [PAINT] Texture retention pass failed; retrying next tick");
            }

            await Task.Delay(Interval, stoppingToken);
        }
    }
}
