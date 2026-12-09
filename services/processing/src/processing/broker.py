"""RabbitMQ consumer loop (aio-pika, ADR 0004 + ADR 0023).

The worker never declares the topology: the queues, exchanges and bindings are
created by the broker definitions (infra/rabbitmq/definitions.template.json),
so a service cannot silently change the contract. Publishes go to the existing
event exchange with the event name as the routing key and are persistent.
"""

from __future__ import annotations

import asyncio

import aio_pika
import structlog

from .config import Settings
from .events import InvalidEventError
from .s3 import S3Storage
from .worker import ProcessingWorker

log = structlog.get_logger(__name__)


class AioPikaPublisher:
    """Publishes persistent JSON messages to an existing event exchange."""

    def __init__(self, channel: aio_pika.abc.AbstractChannel) -> None:
        self._channel = channel

    async def publish(self, exchange: str, body: str) -> None:
        target = await self._channel.get_exchange(exchange, ensure=False)
        await target.publish(
            aio_pika.Message(
                body=body.encode("utf-8"),
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            ),
            routing_key=exchange,
        )


async def run(settings: Settings, is_ready=None) -> None:
    """Consume ``processing.inbox`` until cancelled (the process entry point)."""
    connection = await aio_pika.connect_robust(settings.amqp_url)
    async with connection:
        channel = await connection.channel()
        await channel.set_qos(prefetch_count=settings.prefetch_count)

        # passive=True: the queue exists (the definitions created it), and the
        # worker must not fight the broker over its arguments (ADR 0023).
        queue = await channel.declare_queue(settings.processing_queue, durable=True, passive=True)

        storage = S3Storage(settings)
        worker = ProcessingWorker(settings, storage, AioPikaPublisher(channel))

        if is_ready is not None:
            is_ready()

        async def on_message(message: aio_pika.abc.AbstractIncomingMessage) -> None:
            async with message.process(ignore_processed=True):
                try:
                    await worker.handle(message.body)
                except InvalidEventError as exc:
                    # Broken JSON / schema violation: it can never succeed, so
                    # it goes to the DLQ without a retry loop (ADR 0023).
                    log.warning(
                        "invalid_event_rejected_to_dlq",
                        error=str(exc),
                        message_id=message.message_id,
                    )
                    await message.nack(requeue=False)
                    return
                except Exception:
                    # The worker already published a *Failed event; the message
                    # itself must not bounce forever either.
                    log.exception("message_failed", message_id=message.message_id)
                    await message.nack(requeue=False)
                    return

            await message.ack()

        await queue.consume(on_message)
        log.info(
            "processing_worker_started",
            queue=settings.processing_queue,
            fake=settings.processing_fake,
        )

        # Run until the process is signalled (aio-pika keeps the loop alive).
        await asyncio.Future()
