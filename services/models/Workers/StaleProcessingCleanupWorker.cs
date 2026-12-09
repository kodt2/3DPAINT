using ThreePaint.Models.Options;

namespace ThreePaint.Models.Workers;

/// <summary>
/// Hosted worker that runs the Processing-timeout sweep (step 6.1, ADR 0023)
/// every <c>PROCESSING_SWEEP_INTERVAL_SECONDS</c> (default 5 minutes).
///
/// Each pass gets its own DI scope (the sweep needs a scoped AppDbContext); a
/// failed pass is logged and retried on the next tick, never fatal for the
/// process. The interval is short compared to the timeout itself
/// (PROCESSING_TIMEOUT_MINUTES, default 30), so a lost event is cleaned up
/// within timeout + one interval.
/// </summary>
public sealed class StaleProcessingCleanupWorker : BackgroundService
{
    /// <summary>Floor for the configured interval: never hot-loop on a typo.</summary>
    private static readonly TimeSpan MinInterval = TimeSpan.FromSeconds(5);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly Func<TimeSpan> _interval;
    private readonly ILogger<StaleProcessingCleanupWorker> _logger;

    public StaleProcessingCleanupWorker(
        IServiceScopeFactory scopeFactory,
        MessagingOptions messaging,
        ILogger<StaleProcessingCleanupWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _interval = () => TimeSpan.FromSeconds(Math.Max(MinInterval.TotalSeconds, messaging.SweepIntervalSeconds));
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // The first pass runs immediately: a restart of the service is the
        // most likely moment to discover a model stuck in Processing.
        using var timer = new PeriodicTimer(_interval());
        do
        {
            await RunPassSafelyAsync(stoppingToken);
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private async Task RunPassSafelyAsync(CancellationToken cancellationToken)
    {
        try
        {
            using var scope = _scopeFactory.CreateScope();
            var sweep = scope.ServiceProvider.GetRequiredService<StaleProcessingCleanupService>();
            var failed = await sweep.RunOnceAsync(cancellationToken);
            if (failed > 0)
            {
                _logger.LogInformation(
                    ">>> [TIMEOUT] Pass finished, {Failed} stale Processing model(s) failed", failed);
            }
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logger.LogError(
                ex,
                ">>> [TIMEOUT] Pass failed; the next tick will retry (a stuck model is not critical-path)");
        }
    }
}
