using Microsoft.EntityFrameworkCore;

namespace ThreePaint.Models.Messaging;

/// <summary>
/// The idempotency marker of a consumed event (step 6.1, ADR 0023).
///
/// The INSERT runs on the same connection and inside the same transaction as
/// the model update that follows, and <c>ON CONFLICT DO NOTHING</c> makes it
/// atomic: a duplicate delivery inserts nothing (returns 0) and the consumer
/// becomes a no-op, while a crash between the marker and the model update
/// rolls both back — the event is neither lost nor applied twice.
/// </summary>
internal static class ProcessedEventRecorder
{
    public static Task<int> TryRecordAsync(
        AppDbContext context,
        Guid eventId,
        CancellationToken cancellationToken) =>
        context.Database.ExecuteSqlInterpolatedAsync(
            $"""
             INSERT INTO "ProcessedEvents" ("event_id", "processed_at")
             VALUES ({eventId.ToString()}, {DateTime.UtcNow})
             ON CONFLICT ("event_id") DO NOTHING
             """,
            cancellationToken);
}
