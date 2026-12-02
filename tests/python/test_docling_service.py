"""Pure-Python unit tests for docling_service runtime config and bounded task store."""

from __future__ import annotations

import unittest

from docling_service.runtime import (
    ServiceConfig,
    TaskRecord,
    TaskStore,
    format_startup_config_line,
    load_service_config,
)


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class LoadServiceConfigTests(unittest.TestCase):
    def test_defaults_enable_auto_gpu_acceleration(self) -> None:
        # 无环境变量时默认恢复自动 GPU 加速：device=auto（Docling 自行探测 CUDA 等
        # 加速器，不可用回退 CPU）、num_threads=4；max_workers/任务表有界默认不变。
        cfg = load_service_config({})
        self.assertEqual(
            cfg,
            ServiceConfig(
                device="auto",
                num_threads=4,
                max_workers=2,
                max_completed_tasks=16,
                task_ttl_seconds=600.0,
            ),
        )

    def test_explicit_cpu_and_thread_overrides_are_preserved(self) -> None:
        # 显式覆盖仍生效：cpu 强制走 CPU（不自动探测），线程数可显式降配。
        cfg = load_service_config(
            {
                "READEVA_DOCLING_DEVICE": "cpu",
                "READEVA_DOCLING_NUM_THREADS": "2",
            },
        )
        self.assertEqual(cfg.device, "cpu")
        self.assertEqual(cfg.num_threads, 2)

    def test_valid_env_overrides(self) -> None:
        cfg = load_service_config(
            {
                "READEVA_DOCLING_DEVICE": "CUDA:0",
                "READEVA_DOCLING_NUM_THREADS": "4",
                "READEVA_DOCLING_MAX_WORKERS": "3",
                "READEVA_DOCLING_MAX_TASKS": "32",
                "READEVA_DOCLING_TASK_TTL_SECONDS": "120.5",
            },
        )
        self.assertEqual(cfg.device, "cuda:0")
        self.assertEqual(cfg.num_threads, 4)
        self.assertEqual(cfg.max_workers, 3)
        self.assertEqual(cfg.max_completed_tasks, 32)
        self.assertEqual(cfg.task_ttl_seconds, 120.5)

    def test_invalid_device_fails_fast(self) -> None:
        for bad in ("tpu", "cuda:abc", "cuda:-1"):
            with self.subTest(device=bad):
                with self.assertRaises(ValueError):
                    load_service_config({"READEVA_DOCLING_DEVICE": bad})

    def test_invalid_numeric_env_fails_fast(self) -> None:
        invalid_cases = [
            {"READEVA_DOCLING_NUM_THREADS": "0"},
            {"READEVA_DOCLING_NUM_THREADS": "abc"},
            {"READEVA_DOCLING_MAX_WORKERS": "-2"},
            {"READEVA_DOCLING_MAX_TASKS": "0"},
            {"READEVA_DOCLING_TASK_TTL_SECONDS": "0"},
            {"READEVA_DOCLING_TASK_TTL_SECONDS": "nan"},
            {"READEVA_DOCLING_TASK_TTL_SECONDS": "inf"},
        ]
        for env in invalid_cases:
            with self.subTest(env=env):
                with self.assertRaises(ValueError):
                    load_service_config(env)


class FormatStartupConfigLineTests(unittest.TestCase):
    """启动日志行：一次清晰输出请求 device / Docling 实际解析 device / 线程 / 工作池。"""

    def test_line_contains_all_values_on_a_single_line(self) -> None:
        line = format_startup_config_line(
            requested_device="auto",
            resolved_device="cuda:0",
            num_threads=4,
            max_workers=2,
        )
        self.assertNotIn("\n", line)
        self.assertIn("device=auto", line)
        self.assertIn("resolved: cuda:0", line)
        self.assertIn("num_threads=4", line)
        self.assertIn("max_workers=2", line)

    def test_resolved_device_is_not_an_inference_of_requested(self) -> None:
        # 请求 auto 而实际落到 CPU 时，日志必须如实区分请求值与解析值。
        line = format_startup_config_line(
            requested_device="auto",
            resolved_device="cpu",
            num_threads=4,
            max_workers=2,
        )
        self.assertIn("device=auto", line)
        self.assertIn("resolved: cpu", line)

    def test_explicit_cpu_reports_matching_resolution(self) -> None:
        line = format_startup_config_line(
            requested_device="cpu",
            resolved_device="cpu",
            num_threads=2,
            max_workers=2,
        )
        self.assertIn("device=cpu", line)
        self.assertIn("resolved: cpu", line)
        self.assertIn("num_threads=2", line)


class TaskStoreTests(unittest.TestCase):
    def test_evicts_oldest_completed_tasks_when_exceeding_max_completed(self) -> None:
        clock = FakeClock()
        store = TaskStore(max_completed=2, ttl_seconds=600.0, clock=clock)

        t1 = TaskRecord(task_id="t1")
        t2 = TaskRecord(task_id="t2")
        t3 = TaskRecord(task_id="t3")
        for task in (t1, t2, t3):
            store.add(task)

        store.mark_success("t1", {"image": "data:image/png;base64,AAA"})
        clock.advance(1.0)
        store.mark_success("t2", {"image": "data:image/png;base64,BBB"})
        clock.advance(1.0)
        store.mark_success("t3", {"image": "data:image/png;base64,CCC"})

        self.assertIsNone(store.get("t1"))
        # Evicted task payload is cleared to release large base64 buffers promptly.
        self.assertIsNone(t1.json_content)
        self.assertIsNotNone(store.get("t2"))
        self.assertIsNotNone(store.get("t3"))
        self.assertEqual(len(store), 2)

    def test_in_flight_tasks_are_never_evicted(self) -> None:
        clock = FakeClock()
        store = TaskStore(max_completed=1, ttl_seconds=10.0, clock=clock)

        running = TaskRecord(task_id="running")
        done1 = TaskRecord(task_id="done1")
        done2 = TaskRecord(task_id="done2")
        store.add(running)
        store.add(done1)
        store.add(done2)

        store.mark_success("done1", {"ok": 1})
        clock.advance(20.0)
        store.mark_failure("done2", [{"kind": "internal", "message": "boom"}])

        self.assertIsNotNone(store.get("running"))
        self.assertIsNone(store.get("done1"))
        self.assertIsNotNone(store.get("done2"))
        self.assertEqual(store.get("done2").status, "failure")

    def test_completed_tasks_expire_after_ttl(self) -> None:
        clock = FakeClock()
        store = TaskStore(max_completed=10, ttl_seconds=30.0, clock=clock)

        t1 = TaskRecord(task_id="t1")
        store.add(t1)
        store.mark_success("t1", {"pages": [1]})

        clock.advance(29.9)
        self.assertIsNotNone(store.get("t1"))

        clock.advance(0.2)
        self.assertIsNone(store.get("t1"))
        self.assertIsNone(t1.json_content)
        self.assertEqual(len(store), 0)


if __name__ == "__main__":
    unittest.main()
