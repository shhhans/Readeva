"""Readeva 的 Docling 解析服务（docling-serve 兼容线协议的最小本地实现）。

本服务是独立进程（Windows 本机用 conda 环境 `readeva` 运行），负责把 docling
库包装成 HTTP 接口；Readeva 服务端通过可配置地址（READEVA_DOCLING_URL）访问它，
发送单页 PDF 字节流并消费结构化结果，契约不依赖共享文件路径。

线协议与 docling-serve 保持一致（便于将来替换为远端 docling-serve 或解析项目
的正式服务）：

- POST /v1/convert/file/async   提交转换（multipart，files 字段 + 可选转换选项）
- GET  /v1/status/poll/{task_id} 任务状态 pending|started|success|failure
- GET  /v1/result/{task_id}     结果 {document: {json_content}, status, errors}
- GET  /config-catalog          配置目录（Issue #31：按本机实际 Docling 版本
                                自省全部 PDF 管线配置字段/默认值/可选模型与引擎
                                分支，及依赖资源可用性探测）

服务本身无持久状态（任务表保存在内存），解析在进程内线程池执行。

运行（仓库根目录）：

    conda run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001
"""

from __future__ import annotations

import importlib.metadata
import io
import json
import shutil
import threading
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile

from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.io import DocumentStream

app = FastAPI(title="Readeva Docling Service", version="0.1.0")

# 图片以内嵌 data URI 随 DoclingDocument 返回（客户端直接展示图片资源）。
_PIPELINE_OPTIONS = PdfPipelineOptions()
_PIPELINE_OPTIONS.generate_picture_images = True
_PIPELINE_OPTIONS.images_scale = 2.0

_CONVERTER = DocumentConverter(
    format_options={
        InputFormat.PDF: PdfFormatOption(pipeline_options=_PIPELINE_OPTIONS),
    }
)

# 解析是 CPU 重活；线程池并发 2 与 Readeva 服务端默认并发（READEVA_PARSE_CONCURRENCY）
# 对齐：同一进程共享已加载模型，内存不翻倍、CPU 翻倍；本机 2GB pagefile 下 2 是稳妥上限。
_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="docling")


@dataclass
class _Task:
    task_id: str
    status: str = "started"  # pending|started|success|failure
    json_content: Optional[dict] = None
    errors: list = field(default_factory=list)

    def detail(self) -> dict:
        return {
            "task_id": self.task_id,
            "task_status": self.status,
            "task_position": 0,
            "task_meta": None,
        }


_TASKS: dict[str, _Task] = {}
_LOCK = threading.Lock()

_SUCCESS_STATUSES = {ConversionStatus.SUCCESS, ConversionStatus.PARTIAL_SUCCESS}


# ---------------------------------------------------------------------------
# 配置目录与逐请求选项（Issue #31 实验台）。
#
# 目录在运行时自省（PdfPipelineOptions 默认值 + docling 枚举），保证「按运行
# 服务实际 Docling 版本」展示全部 PDF 管线配置及可选模型/引擎分支；依赖探测
# 只读不装（importlib.metadata / shutil.which / 目录存在性），缺资源由使用者
# 自行准备。全部反射访问都用 getattr 守护：docling 升级后缺失的属性对应字段
# 自动从目录中消失，不会让服务崩溃。
# ---------------------------------------------------------------------------


def _docling_version() -> str:
    try:
        return importlib.metadata.version("docling")
    except Exception:  # noqa: BLE001
        return "unknown"


def _pkg_available(name: str) -> bool:
    try:
        importlib.metadata.version(name)
        return True
    except Exception:  # noqa: BLE001
        return False


def _first_existing_dir(paths: list[Path]) -> Optional[Path]:
    for path in paths:
        try:
            if path.exists() and path.is_dir() and any(path.iterdir()):
                return path
        except OSError:
            continue
    return None


def _models_resource(resource_id: str, label: str, candidates: list[Path], note: str) -> dict:
    found = _first_existing_dir(candidates)
    return {
        "id": resource_id,
        "label": label,
        "kind": "models",
        "available": found is not None,
        "path": str(found) if found else None,
        "note": None if found is not None else note,
    }


def _hf_cache_dirs() -> list[Path]:
    home = Path.home()
    hf_home = Path(str(__import__("os").environ.get("HF_HOME") or (home / ".cache" / "huggingface")))
    return [hf_home / "hub"]


# OCR 引擎 kind → pip 依赖（探测不装）；kind 值在运行时从 docling 选项类自省。
_ENGINE_DEPS = {
    "easyocr": ["pkg:easyocr"],
    "tesserocr": ["pkg:tesserocr"],
    "rapidocr": ["pkg:rapidocr_onnxruntime"],
}

# VLM 模型分支（管线 = vlm 时可选）：HF 模型仓库需自行准备（本实现绝不下载）。
_VLM_MODELS = [
    {"value": "granite-docling", "label": "Granite-Docling-258M（默认）", "repo": "ibm-granite/granite-docling-258M"},
    {"value": "smoldocling", "label": "SmolDocling-256M-preview", "repo": "ds4sd/SmolDocling-256M-preview"},
]


def _ocr_engine_choices() -> tuple[list[dict], list[dict]]:
    """从 docling 运行时自省 OCR 引擎 kind 与依赖资源状态。"""
    choices: list[dict] = [{"value": "auto", "label": "自动（按可用引擎选择）", "deps": []}]
    resources: list[dict] = []
    option_classes = []
    try:
        from docling.datamodel.pipeline_options import EasyOcrOptions, RapidOcrOptions, TesseractOcrOptions

        option_classes = [EasyOcrOptions, TesseractOcrOptions, RapidOcrOptions]
    except Exception:  # noqa: BLE001 自省失败时仅提供 auto
        pass
    seen: set[str] = set()
    for cls in option_classes:
        try:
            kind = cls().kind
        except Exception:  # noqa: BLE001
            continue
        if kind in seen:
            continue
        seen.add(kind)
        deps = _ENGINE_DEPS.get(kind, [])
        for dep in deps:
            if dep.startswith("pkg:"):
                package = dep.removeprefix("pkg:")
                resources.append(
                    {
                        "id": dep,
                        "label": f"Python 包 {package}（{kind} 引擎依赖）",
                        "kind": "package",
                        "available": _pkg_available(package),
                        "note": None
                        if _pkg_available(package)
                        else f"{kind} OCR 引擎需要 {package}；请自行安装后使用（实现不会自动安装）",
                    }
                )
        choices.append({"value": kind, "label": kind, "deps": deps})
    return choices, resources


def _vlm_fields_and_resources() -> tuple[Optional[dict], list[dict]]:
    choices: list[dict] = []
    resources: list[dict] = []
    for spec in _VLM_MODELS:
        repo_resource = f"models:hf:{spec['repo']}"
        cache_name = "models--" + spec["repo"].replace("/", "--")
        found = _first_existing_dir([cache / cache_name for cache in _hf_cache_dirs()])
        resources.append(
            {
                "id": repo_resource,
                "label": f"VLM 模型权重 {spec['repo']}",
                "kind": "models",
                "available": found is not None,
                "path": str(found) if found else None,
                "note": None if found is not None else "模型权重未就绪：请自行准备（实现不会下载；docling 默认缓存目录为 HF hub 缓存，可用 DOCLING_ARTIFACTS_PATH/HF_HOME 指向预下载目录）",
            }
        )
        choices.append({"value": spec["value"], "label": spec["label"], "deps": ["pkg:transformers", "pkg:accelerate", repo_resource]})
    field = {
        "key": "vlm_model",
        "type": "string",
        "default": choices[0]["value"] if choices else None,
        "choices": choices,
        "requires": {"key": "pipeline", "values": ["vlm"]},
        "description": "VLM 管线使用的视觉语言模型（切换解析管线到 vlm 后生效）；模型权重与推理依赖需自行准备。",
    }
    return field, resources


_CATALOG_CACHE: Optional[dict] = None
_CATALOG_LOCK = threading.Lock()


def _build_config_catalog() -> dict:
    """按本机实际 Docling 版本构建配置目录（字段/默认值/分支/资源探测）。"""
    version = _docling_version()
    resources: list[dict] = [
        {
            "id": "pkg:docling",
            "label": f"Docling {version}",
            "kind": "package",
            "available": version != "unknown",
            "note": None if version != "unknown" else "docling 包不可读：解析服务依赖未就绪",
        }
    ]
    try:
        pipeline_options = PdfPipelineOptions()
        default_ocr = bool(getattr(pipeline_options, "do_ocr", True))
        default_ocr_kind = getattr(getattr(pipeline_options, "ocr_options", None), "kind", "auto")
        default_table_mode = getattr(
            getattr(pipeline_options, "table_structure_options", None), "mode", None
        )
        default_table_mode = getattr(default_table_mode, "value", "accurate")
    except Exception:  # noqa: BLE001 极端情况：docling 选项模型不可读
        pipeline_options = None
        default_ocr, default_ocr_kind, default_table_mode = True, "auto", "accurate"

    engine_choices, engine_resources = _ocr_engine_choices()
    resources.extend(engine_resources)
    vlm_field, vlm_resources = _vlm_fields_and_resources()
    resources.extend(vlm_resources)
    for package in ("transformers", "accelerate"):
        available = _pkg_available(package)
        resources.append(
            {
                "id": f"pkg:{package}",
                "label": f"Python 包 {package}（VLM/增强模型推理依赖）",
                "kind": "package",
                "available": available,
                "note": None if available else f"VLM 管线与模型增强需要 {package}；请自行安装后使用（实现不会自动安装）",
            }
        )

    # 解析管线标准模型工件（layout/tableformer 等权重缓存目录）。
    artifacts_env = __import__("os").environ.get("DOCLING_ARTIFACTS_PATH")
    home = Path.home()
    artifact_candidates = ([Path(artifacts_env)] if artifacts_env else []) + [
        home / ".cache" / "docling" / "models",
        home / ".cache" / "docling",
    ]
    resources.append(
        _models_resource(
            "models:docling-artifacts",
            "Docling 标准管线模型工件（layout/tableformer 等）",
            artifact_candidates,
            "模型工件未就绪：docling 首次使用会尝试联网下载（2GB pagefile 机器请预先准备），" "或设置 DOCLING_ARTIFACTS_PATH 指向已就绪目录；实现不会下载。",
        )
    )

    fields = [
        {
            "key": "to_formats",
            "type": "array",
            "itemType": "string",
            "choices": [{"value": value, "label": value, "deps": []} for value in ("md", "json", "html", "text", "doctags")],
            "default": ["md"],
            "description": "转换输出格式（实验台始终返回 json_content 供内容块检查；Readeva 基线会并入 json）。",
        },
        {
            "key": "image_export_mode",
            "type": "string",
            "choices": [
                {"value": "placeholder", "label": "placeholder（占位，不导出图片）", "deps": []},
                {"value": "embedded", "label": "embedded（内嵌 data URI）", "deps": []},
                {"value": "referenced", "label": "referenced（引用）", "deps": []},
            ],
            "default": "embedded",
            "description": "图片导出方式；embedded 时图片以内嵌 data URI 随结果返回（实验台展示需要）。",
        },
        {
            "key": "ocr",
            "type": "boolean",
            "default": default_ocr,
            "description": "是否启用 OCR 文字识别。",
        },
        {
            "key": "force_ocr",
            "type": "boolean",
            "default": False,
            "description": "强制整页 OCR（忽略内嵌文字层；排查文字遗漏时常用）。",
        },
        {
            "key": "ocr_lang",
            "type": "array",
            "itemType": "string",
            "default": [],
            "description": "OCR 语言列表（如 en、ch_sim）；留空使用引擎默认。",
        },
        {
            "key": "ocr_engine",
            "type": "string",
            "choices": engine_choices,
            "default": default_ocr_kind if default_ocr_kind in {c["value"] for c in engine_choices} else "auto",
            "description": "OCR 引擎分支；切换后请检查对应依赖与模型的可用状态。",
        },
        {
            "key": "table_mode",
            "type": "string",
            "choices": [
                {"value": "fast", "label": "fast（快速模式）", "deps": []},
                {"value": "accurate", "label": "accurate（精确模式）", "deps": []},
            ],
            "default": default_table_mode,
            "description": "表格识别模型模式（TableFormer fast/accurate）。",
        },
        {
            "key": "pipeline",
            "type": "string",
            "choices": [
                {"value": "standard", "label": "standard（标准管线）", "deps": []},
                {"value": "vlm", "label": "vlm（视觉语言模型管线）", "deps": ["pkg:transformers", "pkg:accelerate"]},
            ],
            "default": "standard",
            "description": "解析管线分支；vlm 使用视觉语言模型端到端转换，依赖与模型权重需自行准备。",
        },
    ]
    if vlm_field is not None:
        fields.append(vlm_field)
    for key, label in (
        ("do_formula_enrichment", "公式增强模型"),
        ("do_code_enrichment", "代码增强模型"),
        ("do_picture_description", "图片描述模型"),
    ):
        default_value = False
        if pipeline_options is not None:
            default_value = bool(getattr(pipeline_options, key, False))
        fields.append(
            {
                "key": key,
                "type": "boolean",
                "default": default_value,
                "deps": ["pkg:transformers", "pkg:accelerate", "models:docling-artifacts"],
                "description": f"{label}：启用后需要对应增强模型与推理依赖（缺资源时请先准备）。",
            }
        )
    return {"version": version, "fields": fields, "resources": resources}


def get_config_catalog() -> dict:
    global _CATALOG_CACHE
    with _CATALOG_LOCK:
        if _CATALOG_CACHE is None:
            _CATALOG_CACHE = _build_config_catalog()
        return _CATALOG_CACHE


@app.get("/health")
def health() -> dict:
    return {"ok": True, "service": "readeva-docling", "version": _docling_version()}


@app.get("/config-catalog")
def config_catalog() -> dict:
    """配置目录：字段全集/默认值/可选模型与引擎分支 + 依赖资源可用状态。"""
    return get_config_catalog()


@app.post("/v1/convert/file/async")
async def convert_file_async(
    files: list[UploadFile] = File(...),
    # 转换选项（Issue #31 实验台）：docling-serve 兼容表单字段；未提供时用
    # 目录默认。未知字段由 FastAPI 自动忽略（向前兼容新版本字段）。
    to_formats: Optional[list[str]] = Form(None),
    image_export_mode: Optional[str] = Form(None),
    ocr: Optional[bool] = Form(None),
    force_ocr: Optional[bool] = Form(None),
    ocr_lang: Optional[list[str]] = Form(None),
    ocr_engine: Optional[str] = Form(None),
    table_mode: Optional[str] = Form(None),
    pipeline: Optional[str] = Form(None),
    vlm_model: Optional[str] = Form(None),
    do_formula_enrichment: Optional[bool] = Form(None),
    do_code_enrichment: Optional[bool] = Form(None),
    do_picture_description: Optional[bool] = Form(None),
) -> dict:
    """提交字节流转换任务；立即返回 task_id，转换在后台线程执行。"""
    if not files:
        raise HTTPException(status_code=400, detail="no file provided")
    upload = files[0]
    payload = await upload.read()
    task = _Task(task_id=uuid.uuid4().hex)
    with _LOCK:
        _TASKS[task.task_id] = task
    options = {
        key: value
        for key, value in {
            "to_formats": to_formats,
            "image_export_mode": image_export_mode,
            "ocr": ocr,
            "force_ocr": force_ocr,
            "ocr_lang": ocr_lang,
            "ocr_engine": ocr_engine,
            "table_mode": table_mode,
            "pipeline": pipeline,
            "vlm_model": vlm_model,
            "do_formula_enrichment": do_formula_enrichment,
            "do_code_enrichment": do_code_enrichment,
            "do_picture_description": do_picture_description,
        }.items()
        if value is not None
    }
    _EXECUTOR.submit(_convert, task, payload, upload.filename or "page.pdf", options)
    return task.detail()


# 按选项签名缓存 DocumentConverter（Issue #31）：实验台会反复用同一组参数，
# 缓存避免每次重建管线重新加载模型；上限 3 个（含默认），LRU 淘汰——注意每个
# 转换器独立加载模型，本机 2GB pagefile 下不要调大。
_CONVERTER_CACHE: "OrderedDict[str, tuple]" = OrderedDict()
_CONVERTER_CACHE_MAX = 3
_CACHE_LOCK = threading.Lock()


def _options_signature(options: dict) -> str:
    return json.dumps(options, sort_keys=True, ensure_ascii=False)


def _build_converter(options: dict) -> tuple:
    """按选项构建 DocumentConverter；全部反射访问用 try/except 守护，
    单个选项应用失败只记录 warning（不阻断转换），保证升级鲁棒。"""
    warnings: list[str] = []
    pipeline_options = PdfPipelineOptions()
    pipeline_options.generate_picture_images = True
    pipeline_options.images_scale = 2.0
    pipeline_cls = None

    # 图片导出方式（embedded = 内嵌 data URI，实验台展示需要）。
    try:
        image_mode = options.get("image_export_mode", "embedded")
        if image_mode == "embedded":
            pipeline_options.generate_picture_images = True
            pipeline_options.images_scale = 2.0
        else:  # placeholder / referenced：实验台不展示图片资源，不生成副本。
            pipeline_options.generate_picture_images = False
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"image_export_mode 应用失败: {exc}")

    # OCR 开关。
    try:
        pipeline_options.do_ocr = options.get("ocr", True) is not False
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"ocr 应用失败: {exc}")

    # OCR 引擎分支 + 强制整页 + 语言。
    try:
        from docling.datamodel.pipeline_options import (
            EasyOcrOptions,
            OcrMode,
            RapidOcrOptions,
            TesseractOcrOptions,
        )

        engine = options.get("ocr_engine")
        mode = OcrMode.FULL_PAGE if options.get("force_ocr") else None
        lang = [str(item) for item in (options.get("ocr_lang") or [])]
        engine_cls = {
            "easyocr": EasyOcrOptions,
            "tesserocr": TesseractOcrOptions,
            "rapidocr": RapidOcrOptions,
        }.get(engine)
        if engine_cls is not None:
            kwargs: dict = {}
            if lang:
                kwargs["lang"] = lang
            if mode is not None:
                kwargs["mode"] = mode
            pipeline_options.ocr_options = engine_cls(**kwargs)
        elif mode is not None:
            pipeline_options.ocr_options.mode = mode
        if lang and engine_cls is None:
            pipeline_options.ocr_options.lang = lang
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"ocr_engine/force_ocr/ocr_lang 应用失败: {exc}")

    # 表格识别模式分支（TableFormer fast/accurate）。
    try:
        from docling.datamodel.pipeline_options import TableFormerMode

        if options.get("table_mode"):
            pipeline_options.table_structure_options.mode = TableFormerMode(options["table_mode"])
    except Exception as exc:  # noqa: BLE001
        warnings.append(f"table_mode 应用失败: {exc}")

    # 模型增强分支（公式/代码/图片描述）。
    for key in ("do_formula_enrichment", "do_code_enrichment", "do_picture_description"):
        try:
            if key in options:
                setattr(pipeline_options, key, bool(options[key]))
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"{key} 应用失败: {exc}")

    # 解析管线分支（standard / vlm）。
    if options.get("pipeline") == "vlm":
        try:
            from docling.datamodel.pipeline_options import VlmPipelineOptions
            from docling.pipeline.vlm_pipeline import VlmPipeline

            vlm_options = VlmPipelineOptions()
            vlm_options.generate_picture_images = True
            vlm_options.images_scale = 2.0
            repo = next(
                (spec["repo"] for spec in _VLM_MODELS if spec["value"] == options.get("vlm_model")),
                _VLM_MODELS[0]["repo"],
            )
            spec = vlm_options.vlm_options.model_spec
            vlm_options.vlm_options = vlm_options.vlm_options.model_copy(
                update={"model_spec": spec.model_copy(update={"default_repo_id": repo})}
            )
            pipeline_options = vlm_options
            pipeline_cls = VlmPipeline
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError(
                f"vlm 管线不可用（依赖与模型权重需自行准备；本实现不下载）: {exc}"
            ) from exc

    fmt_kwargs: dict = {"pipeline_options": pipeline_options}
    if pipeline_cls is not None:
        fmt_kwargs["pipeline_cls"] = pipeline_cls
    try:
        converter = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(**fmt_kwargs)})
    except TypeError as exc:
        # 旧版 docling 的 PdfFormatOption 可能不接受 pipeline_cls 参数。
        raise RuntimeError(f"构建管线失败（docling 版本兼容）: {exc}") from exc
    return converter, warnings


def _get_converter(options: dict) -> tuple:
    """按选项签名取缓存转换器；未命中时构建并入缓存（LRU，含默认签名）。"""
    # 空选项（未提交任何配置）直接用启动时的默认转换器，避免重复加载模型。
    if not options:
        return _CONVERTER, []
    key = _options_signature(options)
    with _CACHE_LOCK:
        hit = _CONVERTER_CACHE.get(key)
        if hit is not None:
            _CONVERTER_CACHE.move_to_end(key)
            return hit
    converter, warnings = _build_converter(options)
    with _CACHE_LOCK:
        _CONVERTER_CACHE[key] = (converter, warnings)
        while len(_CONVERTER_CACHE) > _CONVERTER_CACHE_MAX:
            _CONVERTER_CACHE.popitem(last=False)
    return converter, warnings


def _convert(task: _Task, payload: bytes, filename: str, options: Optional[dict] = None) -> None:
    try:
        options = options or {}
        try:
            converter, option_warnings = _get_converter(options)
        except RuntimeError as exc:
            task.status = "failure"
            task.errors = [{"kind": "options", "message": str(exc)}]
            return
        stream = DocumentStream(name=filename, stream=io.BytesIO(payload))
        result = converter.convert(stream)
        if result.status not in _SUCCESS_STATUSES:
            task.status = "failure"
            task.errors = [{"kind": "conversion", "message": str(result.status)}]
            return
        task.json_content = result.document.export_to_dict()
        # 选项应用过程中的 warning（个别选项未生效）随结果透出，供实验台检查。
        task.errors = [{"kind": "options", "message": warning} for warning in option_warnings]
        task.status = "success"
    except Exception as exc:  # noqa: BLE001 转换异常统一进入任务失败状态
        task.status = "failure"
        task.errors = [{"kind": "internal", "message": str(exc)}]


@app.get("/v1/status/poll/{task_id}")
def status_poll(task_id: str) -> dict:
    task = _TASKS.get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="unknown task")
    return task.detail()


@app.get("/v1/result/{task_id}")
def fetch_result(task_id: str) -> dict:
    task = _TASKS.get(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="unknown task")
    if task.status not in ("success", "failure"):
        return {"document": {}, "status": task.status, "errors": []}
    if task.status == "failure":
        return {"document": {}, "status": "failure", "errors": task.errors}
    return {
        "document": {"md_content": "", "json_content": task.json_content},
        "status": "success",
        "errors": task.errors,
    }
