namespace ThreePaint.Models.Options;

/// <summary>
/// Messaging settings of the Models service (ADR 0004 MassTransit + raw JSON,
/// ADR 0023 topology/permissions). Read lazily from the top-level environment
/// variables (like Minio's PUBLIC_S3_ENDPOINT, ADR 0009) so the integration
/// test stand can override every value in memory.
///
/// The queue and exchange names are part of the bus contract: they are
/// declared by the broker definitions (infra/rabbitmq/definitions.template.json)
/// and MassTransit must declare exactly the same ones (ADR 0023).
/// </summary>
public class MessagingOptions
{
    // --- topology (ADR 0023) ------------------------------------------------

    /// <summary>Queue the Models service consumes (binds ModelProcessed/ModelProcessingFailed).</summary>
    public const string ModelsQueue = "models.inbox";

    /// <summary>Queue the Processing worker owns (published to by Models).</summary>
    public const string ProcessingQueue = "processing.inbox";

    /// <summary>Dead-letter exchange of both queues (ADR 0023).</summary>
    public const string DeadLetterExchange = "3dpaint.dlx";

    /// <summary>Topic exchanges, one per event type, named after the event.</summary>
    public const string UploadedExchange = "ModelUploaded";
    public const string ProcessedExchange = "ModelProcessed";
    public const string FailedExchange = "ModelProcessingFailed";
    public const string TextureUpdatedExchange = "TextureUpdated";
    // Step 6.5d-4a (ADR 0027): the temporary drawing unwrap. The atlas build is
    // a separate request/response pair, not a ModelProcessed: it never changes
    // the model status, so a failed unwrap cannot make a Ready model unusable.
    public const string AtlasRequestedExchange = "AtlasRequested";
    public const string AtlasReadyExchange = "AtlasReady";
    public const string AtlasFailedExchange = "AtlasFailed";

    /// <summary>Schema version of the events this service produces/consumes (§7.1).</summary>
    public const int SchemaVersion = 1;

    /// <summary>Instant retries before a message goes to the error queue (ADR 0023).</summary>
    public const int ImmediateRetryCount = 3;

    // --- connection ---------------------------------------------------------

    public string Host { get; set; } = "rabbitmq";
    public int Port { get; set; } = 5672;
    public string User { get; set; } = "models";
    public string Password { get; set; } = string.Empty;
    public string VirtualHost { get; set; } = "3dpaint";

    // --- behaviour ----------------------------------------------------------

    /// <summary>
    /// A model stuck in Processing longer than this may be retried
    /// (POST /api/models/{id}/retry, step 6.1).
    /// </summary>
    public double ProcessingStuckTimeoutSeconds { get; set; } = 900;

    /// <summary>
    /// Background sweep (step 6.1): a model that has been Processing longer
    /// than this is moved to Failed with the failure code
    /// <c>processing_timeout</c> (PROCESSING_TIMEOUT_MINUTES, default 30).
    /// The sweep is a last-resort net for a lost/dropped event — the worker
    /// itself has its own, shorter per-file timeout.
    /// </summary>
    public double ProcessingTimeoutMinutes { get; set; } = 30;

    /// <summary>How often the Processing-timeout sweep runs (PROCESSING_SWEEP_INTERVAL_SECONDS, default 300).</summary>
    public double SweepIntervalSeconds { get; set; } = 300;
}
