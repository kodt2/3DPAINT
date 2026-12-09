using MassTransit;
using Microsoft.EntityFrameworkCore;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Domain;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// Consumes <c>ModelProcessingFailed</c> (the Processing worker gave up):
/// moves the model Processing → Failed with the worker's code/reason, so the
/// SPA can show the reason and offer POST /api/models/{id}/retry.
///
/// Same guarantees as <see cref="ModelProcessedConsumer"/>: the <c>eventId</c>
/// marker and the status change commit in one transaction (idempotent, never
/// lost, never applied twice); a deleted model or a stale event is consumed
/// without touching anything.
/// </summary>
public sealed class ModelProcessingFailedConsumer : IConsumer<ModelProcessingFailed>
{
    private readonly AppDbContext _context;
    private readonly ILogger<ModelProcessingFailedConsumer> _logger;

    public ModelProcessingFailedConsumer(AppDbContext context, ILogger<ModelProcessingFailedConsumer> logger)
    {
        _context = context;
        _logger = logger;
    }

    public async Task Consume(ConsumeContext<ModelProcessingFailed> context)
    {
        var message = context.Message;
        var cancellationToken = context.CancellationToken;

        await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);

        var recorded = await ProcessedEventRecorder.TryRecordAsync(_context, message.EventId, cancellationToken);
        if (recorded == 0)
        {
            _logger.LogInformation(
                ">>> [PROCESSING-FAILED] Event {EventId} was already applied; skipping (model {ModelId})",
                message.EventId, message.ModelId);
            return;
        }

        var model = await _context.Models
            .FirstOrDefaultAsync(m => m.id == message.ModelId, cancellationToken);

        if (model is null || model.status != ModelStatus.Processing)
        {
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);

            _logger.LogWarning(
                ">>> [PROCESSING-FAILED] Event {EventId} for model {ModelId} ({Status}); consumed without applying",
                message.EventId, message.ModelId, model?.status.ToString() ?? "<deleted>");
            return;
        }

        model.MoveTo(ModelStatus.Failed, message.Code, message.Reason);

        await _context.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        _logger.LogWarning(
            ">>> [PROCESSING-FAILED] Model {ModelId} failed: {Code} — {Reason}",
            message.ModelId, message.Code, message.Reason);
    }
}
