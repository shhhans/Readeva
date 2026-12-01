"""Readeva 的 Docling 解析服务（docling-serve 兼容线协议的最小本地实现）。

本服务是独立进程（Windows 本机用 conda 环境 `readeva` 运行），负责把 docling
库包装成 HTTP 接口；Readeva 服务端通过可配置地址（READEVA_DOCLING_URL）访问它，
发送单页 PDF 字节流并消费结构化结果，契约不依赖共享文件路径。

线协议与 docling-serve 保持一致（便于将来替换为远端 docling-serve 或解析项目
的正式服务）：

- POST /v1/convert/file/async   提交转换（multipart，files 字段）→ {task_id, task_status}
- GET  /v1/status/poll/{task_id} 任务状态 pending|started|success|failure
- GET  /v1/result/{task_id}     结果 {document: {json_content}, status, errors}

服务本身无持久状态（任务表保存在有界内存缓存中，已完成任务按上限与 TTL 自动驱逐），
解析在进程内线程池执行。

可选环境变量（均为面向低 pagefile 机器的保守默认值）：
- READEVA_DOCLING_DEVICE            加速设备（默认 cpu；支持 cpu|auto|cuda|cuda:<N>|mps）
- READEVA_DOCLING_NUM_THREADS       Docling 推理线程数（默认 2）
- READEVA_DOCLING_MAX_WORKERS       转换线程池大小（默认 2）
- READEVA_DOCLING_MAX_TASKS         内存中最多保留的已完成任务数（默认 16）
- READEVA_DOCLING_TASK_TTL_SECONDS  已完成任务保留秒数（默认 600）

运行（仓库根目录）：

    conda run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001
"""

from __future__ import annotations

import io
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Annotated

from docling.datamodel.accelerator_options import AcceleratorOptions
from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.io import DocumentStream
from fastapi import FastAPI, File, HTTPException, UploadFile

from docling_service.runtime import TaskRecord, TaskStore, load_service_config

_CONFIG = load_service_config()

app = FastAPI(title="Readeva Docling Service", version="0.1.0")

# 图片以内嵌 data URI 随 DoclingDocument 返回（客户端直接展示图片资源）；
# 显式配置 AcceleratorOptions（默认 cpu + 2 线程）避免低 pagefile 机器隐式超配线程/显存。
_PIPELINE_OPTIONS = PdfPipelineOptions(
    accelerator_options=AcceleratorOptions(
        num_threads=_CONFIG.num_threads,
        device=_CONFIG.device,
    ),
)
_PIPELINE_OPTIONS.generate_picture_images = True
_PIPELINE_OPTIONS.images_scale = 2.0

_CONVERTER = DocumentConverter(
    format_options={
        InputFormat.PDF: PdfFormatOption(pipeline_options=_PIPELINE_OPTIONS),
    }
)

# 解析是 CPU 重活；默认线程池并发 2 与 Readeva 服务端默认并发（READEVA_PARSE_CONCURRENCY）
# 对齐：同一进程共享已加载模型，内存不翻倍；本机 2GB pagefile 下 2 是稳妥上限。
_EXECUTOR = ThreadPoolExecutor(
    max_workers=_CONFIG.max_workers,
    thread_name_prefix="docling",
)

# 有界任务表：防止含 images_scale=2.0 base64 PNG 的 json_content 永久滞留导致内存无限增长。
_TASKS = TaskStore(
    max_completed=_CONFIG.max_completed_tasks,
    ttl_seconds=_CONFIG.task_ttl_seconds,
)

_SUCCESS_STATUSES = {ConversionStatus.SUCCESS, ConversionStatus.PARTIAL_SUCCESS}


@app.get("/health")
def health() -> dict:
    return {"ok": True, "service": "readeva-docling"}


@app.post("/v1/convert/file/async")
async def convert_file_async(files: Annotated[list[UploadFile], File(...)]) -> dict:
    """提交字节流转换任务；立即返回 task_id，转换在后台线程执行。"""
    if not files:
        raise HTTPException(status_code=400, detail="no file provided")
    upload = files[0]
    payload = await upload.read()
    task = TaskRecord(task_id=uuid.uuid4().hex)
    _TASKS.add(task)
    _EXECUTOR.submit(_convert, task.task_id, payload, upload.filename or "page.pdf")
    return task.detail()


def _convert(task_id: str, payload: bytes, filename: str) -> None:
    try:
        stream = DocumentStream(name=filename, stream=io.BytesIO(payload))
        result = _CONVERTER.convert(stream)
        if result.status not in _SUCCESS_STATUSES:
            _TASKS.mark_failure(
                task_id,
                [{"kind": "conversion", "message": str(result.status)}],
            )
            return
        _TASKS.mark_success(task_id, result.document.export_to_dict())
    except Exception as exc:  # noqa: BLE001 转换异常统一进入任务失败状态
        _TASKS.mark_failure(task_id, [{"kind": "internal", "message": str(exc)}])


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
