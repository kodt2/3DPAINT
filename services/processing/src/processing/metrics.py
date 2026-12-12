"""In-process counters for the worker (step 6.3, item «наблюдаемость»).

Deliberately dependency-free: the counts are printed periodically as ONE
structured JSON line (`event=processing_metrics`) with the rate-limited
per-code breakdown, so no external monitoring system is required (the project
has none — ADR 0024). The same snapshot feeds `/health/ready`.
"""

from __future__ import annotations

import time
from collections import Counter
from dataclasses import dataclass, field


@dataclass
class Metrics:
    """Counters of finished tasks (processed / failed by code)."""

    started_at: float = field(default_factory=time.monotonic)
    processed: int = 0
    failed: int = 0
    total_ms: float = 0.0
    failed_by_code: Counter[str] = field(default_factory=Counter)

    def record_processed(self, duration_ms: float) -> None:
        self.processed += 1
        self.total_ms += duration_ms

    def record_failed(self, code: str) -> None:
        self.failed += 1
        self.failed_by_code[code] += 1

    @property
    def average_ms(self) -> float:
        return round(self.total_ms / self.processed, 1) if self.processed else 0.0

    def snapshot(self) -> dict[str, object]:
        return {
            "processed": self.processed,
            "failed": self.failed,
            "failed_by_code": dict(self.failed_by_code),
            "average_processed_ms": self.average_ms,
            "tasks": self.processed + self.failed,
            "uptime_seconds": round(time.monotonic() - self.started_at, 1),
        }


METRICS = Metrics()
