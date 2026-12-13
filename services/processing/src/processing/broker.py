"""RabbitMQ consumer loop (aio-pika, ADR 0004 + ADR 0023).

The worker never declares the topology: the queues, exchanges and bindings are
created by the broker definitions (infra/rabbitmq/definitions.template.json),
so a service cannot silently change the contract. Publishes go to the existing
event exchange with the event name as the routing key and are persistent.
"""

from __future__ import annotations

import asyncio
import os
import signal
import uuid

import aio_pika
import structlog

from .config import Settings
from .events import InvalidEventError, message_type
from .metrics import METRICS
from .s3 import S3Storage
from .sandbox import assets_ready, reap_orphan_browsers, three_version
from .worker import ProcessingWorker

log = structlog.get_logger(__name__)


async def _maybe_recycle(settings: Settings) -> None:
    """Exit cleanly after N tasks when the safety valve is configured.

    Long-lived renderer processes accumulate Chromium state; with
    ``PROCESSING_MAX_TASKS>0`` the worker stops itself and the container
    restart policy brings up a fresh one (step 6.3, load-test safety valve).
    """
    if settings.max_tasks_per_process <= 0:
        return
    done = METRICS.processed + METRICS.failed
    if done >= settings.max_tasks_per_process:
        log.info(
            "processing_worker_recycling",
            tasks=done,
            limit=settings.max_tasks_per_process,
            **METRICS.snapshot(),
        )
        os.kill(os.getpid(), signal.SIGTERM)


class AioPikaPublisher:
    """Publishes persistent JSON messages to an existing event exchange."""

    def __init__(self, channel: aio_pika.abc.AbstractChannel) -> None:
        self._channel = channel

    async def publish(self, exchange: str, body: str) -> None:
        target = await self._channel.get_exchange(exchange, ensure=False)
        # MT-MessageType is how a MassTransit consumer routes a RAW JSON
        # message to the right consumer type (ADR 0023, поправка 6.1): the
        # header must carry the CLR type name, see events.message_type().
        await target.publish(
            aio_pika.Message(
                body=body.encode("utf-8"),
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                message_id=str(uuid.uuid4()),
                headers={"MT-MessageType": message_type(exchange)},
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

        # Readiness details for /health/ready (step 6.3): broker consumer up,
        # S3 reachable, renderer assets + three.js version present.
        s3_ready = await asyncio.to_thread(storage.bucket_reachable)
        readiness = {
            "broker": True,
            "s3": s3_ready,
            "three_version": three_version(),
            "renderer_assets": assets_ready(),
        }
        if not s3_ready:
            log.error("s3_not_reachable", endpoint=settings.s3_endpoint, bucket=settings.s3_bucket)

        if is_ready is not None:
            is_ready(readiness)

        async def report_metrics() -> None:
            """Periodic structured counter line (no external monitoring)."""
            while True:
                await asyncio.sleep(settings.metrics_interval_seconds)
                # TD-55: the container's PID 1 must collect the Chromium
                # zombies reparented to it after every sandbox task, otherwise
                # they accumulate until `pids_limit` and every render fails
                # with "Cannot fork".
                reap_orphan_browsers()
                log.info("processing_metrics", **METRICS.snapshot())

        metrics_task = asyncio.create_task(report_metrics())

        async def on_message(message: aio_pika.abc.AbstractIncomingMessage) -> None:
            # Manual ack/nack on purpose: aio-pika's message.process() context
            # manager acks the message itself, so calling ack() inside it raises
            # "Message already processed" and the broker redelivers the message
            # (the processing would run twice).
            try:
                await worker.handle(message.body)
            except InvalidEventError as exc:
                # Broken JSON / schema violation: it can never succeed, so it
                # goes to the DLQ without a retry loop (ADR 0023).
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
            await _maybe_recycle(settings)

        await queue.consume(on_message)
        log.info(
            "processing_worker_started",
            queue=settings.processing_queue,
            fake=settings.processing_fake,
        )

        # Run until the process is signalled (aio-pika keeps the loop alive).
        try:
            await asyncio.Future()
        finally:
            metrics_task.cancel()
