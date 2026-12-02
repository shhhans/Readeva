"""Pure-Python runtime configuration and bounded task store for docling_service.

Kept free of Docling/FastAPI imports so configuration validation and memory-bounded
task eviction can be unit-tested in lightweight CI environments.
"""

from __future__ import annotations

import math
import os
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field

_VALID_DEVICES = frozenset({"cpu", "auto", "cuda", "mps"})
_CUDA_INDEX_RE = re.compile(r"^cuda:[0-9]+$")


@dataclass(frozen=True)
class ServiceConfig:
    """Runtime resource and memory bounds for docling_service.

    Defaults restore automatic GPU acceleration: ``device="auto"`` lets Docling
    pick the best available accelerator (CUDA/MPS/XPU, falling back to CPU) via
    its own device resolution at model initialization. Explicit env overrides
    keep the previous conservative behavior available (e.g. forced ``cpu``).
    """

    device: str = "auto"
    num_threads: int = 4
    max_workers: int = 2
    max_completed_tasks: int = 16
    task_ttl_seconds: float = 600.0


def _parse_positive_int(env: Mapping[str, str], name: str, default: int) -> int:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be a positive integer, got {raw!r}") from exc
    if value < 1:
        raise ValueError(f"{name} must be >= 1, got {value}")
    return value


def _parse_positive_float(env: Mapping[str, str], name: str, default: float) -> float:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    try:
        value = float(raw.strip())
    except ValueError as exc:
        raise ValueError(f"{name} must be a positive number, got {raw!r}") from exc
    if not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a finite number > 0, got {raw!r}")
    return value


def _parse_device(env: Mapping[str, str], name: str, default: str) -> str:
    raw = env.get(name)
    if raw is None or raw == "":
        return default
    value = raw.strip().lower()
    if value in _VALID_DEVICES or _CUDA_INDEX_RE.match(value):
        return value
    raise ValueError(
        f"{name} must be one of cpu, auto, cuda, cuda:<index>, mps; got {raw!r}",
    )


def load_service_config(env: Mapping[str, str] | None = None) -> ServiceConfig:
    """Load and validate docling_service configuration from environment variables."""
    source = os.environ if env is None else env
    return ServiceConfig(
        device=_parse_device(source, "READEVA_DOCLING_DEVICE", "auto"),
        num_threads=_parse_positive_int(source, "READEVA_DOCLING_NUM_THREADS", 4),
        max_workers=_parse_positive_int(source, "READEVA_DOCLING_MAX_WORKERS", 2),
        max_completed_tasks=_parse_positive_int(source, "READEVA_DOCLING_MAX_TASKS", 16),
        task_ttl_seconds=_parse_positive_float(source, "READEVA_DOCLING_TASK_TTL_SECONDS", 600.0),
    )


def format_startup_config_line(
    *,
    requested_device: str,
    resolved_device: str,
    num_threads: int,
    max_workers: int,
) -> str:
    """Format the one-line startup configuration summary.

    Reports both the *requested* device (env/config value, e.g. ``auto``) and
    the *resolved* device Docling actually uses (e.g. ``cuda:0``/``cpu``), so
    automatic acceleration is observable at startup without inferring one
    from the other.
    """
    return (
        "docling_service config: "
        f"device={requested_device} (resolved: {resolved_device}), "
        f"num_threads={num_threads}, max_workers={max_workers}"
    )


@dataclass
class TaskRecord:
    """In-memory conversion task state."""

    task_id: str
    status: str = "started"  # pending|started|success|failure
    json_content: dict | None = None
    errors: list = field(default_factory=list)
    completed_at: float | None = None

    def detail(self) -> dict:
        return {
            "task_id": self.task_id,
            "task_status": self.status,
            "task_position": 0,
            "task_meta": None,
        }


class TaskStore:
    """Thread-safe bounded task store with TTL + FIFO eviction for completed tasks.

    In-flight tasks (`pending`/`started`) are never evicted. Completed tasks
    (`success`/`failure`, which can hold large base64 PNG payloads in `json_content`)
    are evicted once expired by TTL or when completed count exceeds `max_completed`.
    """

    def __init__(
        self,
        *,
        max_completed: int = 16,
        ttl_seconds: float = 600.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_completed < 1:
            raise ValueError(f"max_completed must be >= 1, got {max_completed}")
        if not math.isfinite(ttl_seconds) or ttl_seconds <= 0:
            raise ValueError(f"ttl_seconds must be finite and > 0, got {ttl_seconds}")
        self._max_completed = max_completed
        self._ttl_seconds = ttl_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._tasks: dict[str, TaskRecord] = {}
        self._completed: OrderedDict[str, float] = OrderedDict()

    def add(self, task: TaskRecord) -> None:
        with self._lock:
            self._evict_locked(self._clock())
            self._tasks[task.task_id] = task

    def get(self, task_id: str) -> TaskRecord | None:
        with self._lock:
            self._evict_locked(self._clock())
            return self._tasks.get(task_id)

    def mark_success(self, task_id: str, json_content: dict) -> None:
        with self._lock:
            now = self._clock()
            task = self._tasks.get(task_id)
            if task is None:
                return
            task.json_content = json_content
            task.status = "success"
            task.completed_at = now
            self._completed[task_id] = now
            self._completed.move_to_end(task_id)
            self._evict_locked(now)

    def mark_failure(self, task_id: str, errors: list) -> None:
        with self._lock:
            now = self._clock()
            task = self._tasks.get(task_id)
            if task is None:
                return
            task.json_content = None
            task.errors = errors
            task.status = "failure"
            task.completed_at = now
            self._completed[task_id] = now
            self._completed.move_to_end(task_id)
            self._evict_locked(now)

    def evict_expired(self) -> int:
        with self._lock:
            return self._evict_locked(self._clock())

    def __len__(self) -> int:
        with self._lock:
            return len(self._tasks)

    def _evict_locked(self, now: float) -> int:
        evicted = 0
        # 1. TTL eviction (OrderedDict is ordered by completion time).
        while self._completed:
            oldest_id, completed_at = next(iter(self._completed.items()))
            if now - completed_at < self._ttl_seconds:
                break
            self._completed.popitem(last=False)
            self._drop_task_locked(oldest_id)
            evicted += 1
        # 2. Capacity eviction for completed tasks.
        while len(self._completed) > self._max_completed:
            oldest_id, _ = self._completed.popitem(last=False)
            self._drop_task_locked(oldest_id)
            evicted += 1
        return evicted

    def _drop_task_locked(self, task_id: str) -> None:
        task = self._tasks.pop(task_id, None)
        if task is not None:
            task.json_content = None
