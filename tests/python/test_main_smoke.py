"""Lightweight import and route-structure smoke tests for docling_service.main.

Stubs out heavy runtime dependencies (`docling`, `docling_core`, `fastapi`) so CI can
verify module import, configuration wiring, route registration, and wire-protocol
handlers in Python 3.10 without downloading model weights or torch.
"""

from __future__ import annotations

import contextlib
import importlib
import io
import sys
import types
import unittest
from enum import Enum
from unittest import mock

from docling_service.runtime import ServiceConfig, TaskRecord


class _StubHTTPException(Exception):
    def __init__(self, status_code: int, detail: str = "") -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class _StubFastAPI:
    def __init__(self, *, title: str = "", version: str = "") -> None:
        self.title = title
        self.version = version
        self.routes: list[tuple[str, str, object]] = []

    def get(self, path: str):
        def decorator(fn):
            self.routes.append(("GET", path, fn))
            return fn

        return decorator

    def post(self, path: str):
        def decorator(fn):
            self.routes.append(("POST", path, fn))
            return fn

        return decorator


def _build_stub_modules() -> dict[str, types.ModuleType]:
    class ConversionStatus(Enum):
        SUCCESS = "success"
        PARTIAL_SUCCESS = "partial_success"
        FAILURE = "failure"

    class InputFormat(Enum):
        PDF = "pdf"

    class AcceleratorOptions:
        def __init__(self, *, num_threads: int, device: str) -> None:
            self.num_threads = num_threads
            self.device = device

    class PdfPipelineOptions:
        def __init__(self, *, accelerator_options: AcceleratorOptions) -> None:
            self.accelerator_options = accelerator_options
            self.generate_picture_images = False
            self.images_scale = 1.0

    class PdfFormatOption:
        def __init__(self, *, pipeline_options: PdfPipelineOptions, pipeline_cls=None) -> None:
            self.pipeline_options = pipeline_options
            self.pipeline_cls = pipeline_cls

    class DocumentConverter:
        def __init__(self, *, format_options: dict) -> None:
            self.format_options = format_options

        def convert(self, stream):  # pragma: no cover - overridden per test
            raise NotImplementedError

    class DocumentStream:
        def __init__(self, *, name: str, stream) -> None:
            self.name = name
            self.stream = stream

    docling_mod = types.ModuleType("docling")
    datamodel_mod = types.ModuleType("docling.datamodel")
    accel_mod = types.ModuleType("docling.datamodel.accelerator_options")
    accel_mod.AcceleratorOptions = AcceleratorOptions
    base_mod = types.ModuleType("docling.datamodel.base_models")
    base_mod.ConversionStatus = ConversionStatus
    base_mod.InputFormat = InputFormat
    pipeline_mod = types.ModuleType("docling.datamodel.pipeline_options")
    pipeline_mod.PdfPipelineOptions = PdfPipelineOptions
    converter_mod = types.ModuleType("docling.document_converter")
    converter_mod.DocumentConverter = DocumentConverter
    converter_mod.PdfFormatOption = PdfFormatOption

    class LayoutPostprocessingModel:
        pass

    class StandardPdfPipeline:
        pass

    # 启动日志用 docling 自身的加速器解析入口（main 导入 decide_device）。
    def _stub_decide_device(accelerator_device, supported_devices=None) -> str:
        return "cuda:0" if accelerator_device == "auto" else str(accelerator_device)

    # Issue #35 布局扩展新增的两个 docling 导入（与上方同类：纯类型占位）。
    models_mod = types.ModuleType("docling.models")
    stages_mod = types.ModuleType("docling.models.stages")
    layout_pkg_mod = types.ModuleType("docling.models.stages.layout")
    layout_postprocess_mod = types.ModuleType(
        "docling.models.stages.layout.layout_postprocessing_model"
    )
    layout_postprocess_mod.LayoutPostprocessingModel = LayoutPostprocessingModel
    pipeline_pkg_mod = types.ModuleType("docling.pipeline")
    standard_pipeline_mod = types.ModuleType("docling.pipeline.standard_pdf_pipeline")
    standard_pipeline_mod.StandardPdfPipeline = StandardPdfPipeline
    utils_pkg_mod = types.ModuleType("docling.utils")
    accelerator_utils_mod = types.ModuleType("docling.utils.accelerator_utils")
    accelerator_utils_mod.decide_device = _stub_decide_device

    docling_core_mod = types.ModuleType("docling_core")
    types_mod = types.ModuleType("docling_core.types")
    io_mod = types.ModuleType("docling_core.types.io")
    io_mod.DocumentStream = DocumentStream

    fastapi_mod = types.ModuleType("fastapi")
    fastapi_mod.FastAPI = _StubFastAPI
    fastapi_mod.File = lambda default=...: default
    fastapi_mod.HTTPException = _StubHTTPException
    fastapi_mod.UploadFile = object

    return {
        "docling": docling_mod,
        "docling.datamodel": datamodel_mod,
        "docling.datamodel.accelerator_options": accel_mod,
        "docling.datamodel.base_models": base_mod,
        "docling.datamodel.pipeline_options": pipeline_mod,
        "docling.document_converter": converter_mod,
        "docling.models": models_mod,
        "docling.models.stages": stages_mod,
        "docling.models.stages.layout": layout_pkg_mod,
        "docling.models.stages.layout.layout_postprocessing_model": layout_postprocess_mod,
        "docling.pipeline": pipeline_pkg_mod,
        "docling.pipeline.standard_pdf_pipeline": standard_pipeline_mod,
        "docling.utils": utils_pkg_mod,
        "docling.utils.accelerator_utils": accelerator_utils_mod,
        "docling_core": docling_core_mod,
        "docling_core.types": types_mod,
        "docling_core.types.io": io_mod,
        "fastapi": fastapi_mod,
    }


class DoclingServiceMainSmokeTests(unittest.TestCase):
    def _import_main_with_stubs(self, env: dict[str, str] | None = None):
        stubs = _build_stub_modules()
        saved_main = sys.modules.pop("docling_service.main", None)

        def _restore() -> None:
            loaded = sys.modules.pop("docling_service.main", None)
            if loaded is not None and hasattr(loaded, "_EXECUTOR"):
                loaded._EXECUTOR.shutdown(wait=False)
            if saved_main is not None:
                sys.modules["docling_service.main"] = saved_main

        self.addCleanup(_restore)
        env_patch = mock.patch.dict("os.environ", {} if env is None else env, clear=True)
        mod_patch = mock.patch.dict(sys.modules, stubs)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        mod_patch.start()
        self.addCleanup(mod_patch.stop)

        return importlib.import_module("docling_service.main")

    def test_import_wires_config_pipeline_and_routes(self) -> None:
        main = self._import_main_with_stubs()

        self.assertEqual(
            main._CONFIG,
            ServiceConfig(
                device="auto",
                num_threads=4,
                max_workers=2,
                max_completed_tasks=16,
                task_ttl_seconds=600.0,
            ),
        )
        self.assertTrue(main._PIPELINE_OPTIONS.generate_picture_images)
        self.assertEqual(main._PIPELINE_OPTIONS.images_scale, 2.0)
        self.assertEqual(main._PIPELINE_OPTIONS.accelerator_options.device, "auto")
        self.assertEqual(main._PIPELINE_OPTIONS.accelerator_options.num_threads, 4)

        registered = {(method, path) for method, path, _ in main.app.routes}
        self.assertEqual(
            registered,
            {
                ("GET", "/health"),
                ("POST", "/v1/convert/file/async"),
                ("GET", "/v1/status/poll/{task_id}"),
                ("GET", "/v1/result/{task_id}"),
            },
        )
        self.assertEqual(main.health(), {"ok": True, "service": "readeva-docling"})

    def test_startup_log_reports_requested_and_resolved_config(self) -> None:
        # 启动/解析器初始化必须在单行日志中给出：请求 device、Docling 实际解析
        # device（auto → cuda:0 等由 decide_device 解析，而非由请求值推断）、
        # num_threads、max_workers。
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            main = self._import_main_with_stubs()
        self.assertEqual(main._PIPELINE_OPTIONS.accelerator_options.device, "auto")
        out = stdout.getvalue()
        line = next(
            (ln for ln in out.splitlines() if "docling_service config:" in ln),
            None,
        )
        self.assertIsNotNone(line, f"startup config line missing in output: {out!r}")
        self.assertIn("device=auto", line)
        # stub decide_device: auto → cuda:0（实际解析值 ≠ 请求值的可观察证据）。
        self.assertIn("resolved: cuda:0", line)
        self.assertIn("num_threads=4", line)
        self.assertIn("max_workers=2", line)

    def test_explicit_cpu_env_override_wires_and_logs(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            main = self._import_main_with_stubs(
                {
                    "READEVA_DOCLING_DEVICE": "cpu",
                    "READEVA_DOCLING_NUM_THREADS": "2",
                },
            )
        self.assertEqual(main._CONFIG.device, "cpu")
        self.assertEqual(main._CONFIG.num_threads, 2)
        self.assertEqual(main._PIPELINE_OPTIONS.accelerator_options.device, "cpu")
        self.assertEqual(main._PIPELINE_OPTIONS.accelerator_options.num_threads, 2)
        out = stdout.getvalue()
        line = next(
            (ln for ln in out.splitlines() if "docling_service config:" in ln),
            None,
        )
        self.assertIsNotNone(line, f"startup config line missing in output: {out!r}")
        self.assertIn("device=cpu", line)
        self.assertIn("resolved: cpu", line)
        self.assertIn("num_threads=2", line)

    def test_status_and_result_handlers_enforce_wire_contract(self) -> None:
        main = self._import_main_with_stubs()

        with self.assertRaises(_StubHTTPException) as ctx:
            main.status_poll("unknown")
        self.assertEqual(ctx.exception.status_code, 404)

        with self.assertRaises(_StubHTTPException) as ctx:
            main.fetch_result("unknown")
        self.assertEqual(ctx.exception.status_code, 404)

        fake_doc = mock.Mock()
        fake_doc.export_to_dict.return_value = {"pages": {"1": {"size": {"width": 100}}}}
        fake_result = mock.Mock(status=main.ConversionStatus.SUCCESS, document=fake_doc)
        main._CONVERTER.convert = mock.Mock(return_value=fake_result)

        main._TASKS.add(TaskRecord(task_id="t-smoke"))
        main._convert("t-smoke", b"%PDF-1.4\n", "smoke.pdf")

        poll = main.status_poll("t-smoke")
        self.assertEqual(poll["task_id"], "t-smoke")
        self.assertEqual(poll["task_status"], "success")

        result = main.fetch_result("t-smoke")
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["errors"], [])
        self.assertEqual(
            result["document"]["json_content"], {"pages": {"1": {"size": {"width": 100}}}}
        )


if __name__ == "__main__":
    unittest.main()
