namespace ThreePaint.Models.Workers;

/// <summary>
/// Hosted worker that runs the expired-Pending cleanup (step 5.2,
/// ADR 0021 §6) once an hour. Each pass gets its own DI scope (the
/// service is scoped through AppDbContext); a failed pass is logged and
/// retried on the next tick, never fatal for the process.
/// </summary>
public sealed class PendingModelCleanupWorker : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromHours(1);

    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILogger<PendingModelCleanupWorker> _logger;

    public PendingModelCleanupWorker(
        IServiceScopeFactory scopeFactory,
        ILogger<PendingModelCleanupWorker> logger)
    {
        _scopeFactory = scopeFactory;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Interval);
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
            var cleanup = scope.ServiceProvider.GetRequiredService<PendingModelCleanupService>();
            var removed = await cleanup.RunOnceAsync(cancellationToken);
            if (removed > 0)
            {
                _logger.LogInformation(">>> [CLEANUP] Pass finished, {Removed} expired model(s) removed", removed);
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
                ">>> [CLEANUP] Pass failed; the next tick will retry (expired models are not critical-path)");
        }
    }
}
