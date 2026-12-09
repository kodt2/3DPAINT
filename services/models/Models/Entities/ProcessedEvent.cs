namespace ThreePaint.Models.Entities;

/// <summary>
/// Idempotency marker of a consumed status event (step 6.1, ADR 0023).
/// The primary key is the event's <c>eventId</c>: the insert and the model
/// update commit in ONE transaction, so a duplicate delivery is either fully
/// applied (marker present, the second delivery is a no-op) or not applied at
/// all — a crash between the two never loses the event and never applies it
/// twice. Rows are kept forever (tiny) so a redelivered event can never be
/// re-applied after a restart.
/// </summary>
public class ProcessedEvent
{
    /// <summary>The <c>eventId</c> of the consumed event (uuid as text).</summary>
    public string event_id { get; set; } = string.Empty;

    /// <summary>When the event was applied (UTC, for diagnostics).</summary>
    public DateTime processed_at { get; set; }
}
