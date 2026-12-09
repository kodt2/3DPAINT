"""3DPAINT processing worker (Phase 6.1).

Consumes ``ModelUploaded`` from the RabbitMQ queue ``processing.inbox``,
produces the processed GLB and a preview image, uploads them to S3 and
publishes ``ModelProcessed`` (or ``ModelProcessingFailed``). In 6.1 the
processing itself is a fake (ADR 0023, step 6.1): it copies the original
object and renders a placeholder preview, so the 6.2 real renderer can
replace it without changing the event contract.
"""

__all__ = ["__version__"]

__version__ = "0.1.0"
