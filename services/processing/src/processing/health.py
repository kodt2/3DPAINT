"""Minimal health endpoints (AGENTS.md §5: a worker serves HTTP only for /health).

A tiny stdlib HTTP server runs in a background thread; readiness becomes true
once the broker connection and the consumer are in place.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class _Handler(BaseHTTPRequestHandler):
    probe: Callable[[], tuple[bool, dict[str, object]]]
    metrics: Callable[[], dict[str, object]]

    def do_GET(self) -> None:
        if self.path == "/health/live":
            self._respond(200, {"status": "live"})
        elif self.path == "/health/ready":
            # Readiness = the worker can actually work: the broker consumer is
            # up, S3 answers, the renderer assets are present (step 6.3).
            ready, details = self.probe()
            payload: dict[str, object] = {
                "status": "ready" if ready else "starting",
                **details,
                "metrics": self.metrics(),
            }
            self._respond(200 if ready else 503, payload)
        else:
            self._respond(404, {"status": "not found"})

    def _respond(self, status: int, payload: dict[str, object]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        """Silence the access log: structlog owns the process logs."""


def start_health_server(
    port: int,
    probe: Callable[[], tuple[bool, dict[str, object]]],
    metrics: Callable[[], dict[str, object]],
) -> ThreadingHTTPServer:
    """Start ``/health/live`` + ``/health/ready`` on a daemon thread.

    ``probe`` returns readiness plus the dependency details (broker, S3,
    renderer assets/version); ``metrics`` returns the task counters.
    """
    handler = type(
        "_BoundHandler",
        (_Handler,),
        {"probe": staticmethod(probe), "metrics": staticmethod(metrics)},
    )
    server = ThreadingHTTPServer(("0.0.0.0", port), handler)
    threading.Thread(target=server.serve_forever, name="health", daemon=True).start()
    return server
