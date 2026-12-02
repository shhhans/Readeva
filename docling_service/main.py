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

可选环境变量（device/num_threads 默认启用自动加速；max_workers 与任务表仍为有界保守默认）：
- READEVA_DOCLING_DEVICE            加速设备（默认 auto：Docling 自动探测
  CUDA/MPS/XPU，无加速器时回退 CPU；支持 cpu|auto|cuda|cuda:<N>|mps；显式请求
  的设备在当前机器不可用时启动即失败）
- READEVA_DOCLING_NUM_THREADS       Docling 推理线程数（默认 4）
- READEVA_DOCLING_MAX_WORKERS       转换线程池大小（默认 2）
- READEVA_DOCLING_MAX_TASKS         内存中最多保留的已完成任务数（默认 16）
- READEVA_DOCLING_TASK_TTL_SECONDS  已完成任务保留秒数（默认 600）

启动/解析器初始化时打印一行有效配置：请求 device、Docling 解析后的实际 device
（auto → cuda:0/cpu 等，由 docling 自身的 decide_device 解析而非推断）、
num_threads、max_workers。

Issue #35 输出扩展（readeva_layout）：在 DoclingDocument 之外额外保留——

- Heron 版面模型的**原始预测**（bbox/类别/置信度）：在 layout 后处理阶段运行前
  快照，后处理（置信度过滤、标签重映射、格子归属、bbox 收紧）不得覆盖原始框；
- **提取阶段行级文字单元**：来自版面后处理的格子归属结果（每个 cell 带自身
  bbox 与所属区域），表格区域文字来自表格结构模型的 table_cells（带行列与 bbox）；
- 文档条目 → 最终 cluster 的归属映射（阅读顺序与区域分组在服务端适配层完成）。

旧版消费方忽略 `readeva_layout` 键不受影响；未产出该键的解析结果（远端
docling-serve / 旧记录）继续按原有契约工作。

运行（仓库根目录）：

    conda run -n readeva python -m uvicorn docling_service.main:app --host 127.0.0.1 --port 5001
"""

from __future__ import annotations

import io
import threading
import uuid
import weakref
from concurrent.futures import ThreadPoolExecutor
from typing import Annotated

from docling.datamodel.accelerator_options import AcceleratorOptions
from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling.models.stages.layout.layout_postprocessing_model import (
    LayoutPostprocessingModel,
)
from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline
from docling.utils.accelerator_utils import decide_device
from docling_core.types.io import DocumentStream
from fastapi import FastAPI, File, HTTPException, UploadFile

from docling_service.runtime import (
    TaskRecord,
    TaskStore,
    format_startup_config_line,
    load_service_config,
)

_CONFIG = load_service_config()

app = FastAPI(title="Readeva Docling Service", version="0.2.0")

# 图片以内嵌 data URI 随 DoclingDocument 返回（客户端直接展示图片资源）；
# 显式配置 AcceleratorOptions：默认 auto（Docling 自动探测 CUDA 等加速器）+ 4 线程；
# READEVA_DOCLING_DEVICE/READEVA_DOCLING_NUM_THREADS 显式覆盖仍可回到保守行为。
_PIPELINE_OPTIONS = PdfPipelineOptions(
    accelerator_options=AcceleratorOptions(
        num_threads=_CONFIG.num_threads,
        device=_CONFIG.device,
    ),
)
_PIPELINE_OPTIONS.generate_picture_images = True
_PIPELINE_OPTIONS.images_scale = 2.0

# 启动即解析实际加速设备：decide_device 是 Docling 各模型（layout/OCR/table 等）
# 初始化时共用的解析入口（auto → cuda:0/mps/xpu/cpu），此处日志给出的是同一
# 解析路径的实际值，而非由请求值 auto 推断。显式请求的设备在当前机器不可用
# 时（如无 CUDA 的机器请求 cuda）启动即失败（AcceleratorDeviceNotAvailableError），
# 与首次转换时模型初始化的行为一致（fail-fast，见 CODING_STANDARDS §2）。
_RESOLVED_DEVICE = decide_device(_CONFIG.device)
print(
    "[docling_service] "
    + format_startup_config_line(
        requested_device=_CONFIG.device,
        resolved_device=_RESOLVED_DEVICE,
        num_threads=_CONFIG.num_threads,
        max_workers=_CONFIG.max_workers,
    ),
    flush=True,
)

# ---------------------------------------------------------------------------
# Issue #35：Heron 原始布局预测快照。
#
# docling 的 StandardPdfPipeline 阶段顺序为 preprocess → layout（Heron 检测，
# 产出原始 clusters）→ ocr → layout_postprocess（过滤低置信度、重映射标签、
# 把提取阶段 cell 归属到 cluster、按 cell 收紧 bbox、创建孤儿 cluster）→ table。
# 后处理会用处理结果整体替换 page.predictions.layout，原始预测随即丢失。
#
# 这里以组合包装的方式在后处理模型入口先快照原始 clusters（按 ConversionResult
# 实例 id 归档，转换结束后取出），再委托原始后处理模型；pipeline 与转换结果
# 之间通过实例 id 关联（线程池下同一转换的各阶段共享同一 conv_res 对象）。
#
# 条目生命周期（B1）：每条目额外持有 conv_res 的弱引用，弱引用回调在对象回收
# 时同步弹出条目——转换失败（convert() 抛 ConversionError，result 保持 None）
# 或提前回收的路径上条目也会收敛，模块表不会无限增长。读/写两侧均校验弱引用
# 是否仍指向同一 conv_res，防止对象回收后 id 复用导致陈旧快照被误读。
# 注：docling ConversionResult 是 pydantic 模型，实测支持弱引用但不可哈希，
# 故不能用 WeakKeyDictionary 直接以对象作键；采用「id 键 + 弱引用回收回调 + 身份校验」。
# ---------------------------------------------------------------------------

_RAW_LAYOUT_BY_RESULT: dict[int, tuple[weakref.ref, dict[int, list[dict]]]] = {}
_RAW_LAYOUT_LOCK = threading.Lock()


def _evict_raw_layout_snapshot(result_id: int):
    """构造 conv_res 回收时的条目清理回调（B1：异常/提前回收路径也收敛）。"""

    def _evict(_ref) -> None:
        # 不加 _RAW_LAYOUT_LOCK：回调可能在任意线程持锁期间的对象回收点触发，
        # 而 threading.Lock 不可重入，取锁会死锁。dict.pop 单操作在 GIL 下原子，
        # 且回调仅在 conv_res 死亡后触发——死亡 id 不会再有写入者/读者（读者均
        # 持有活对象引用），无竞态窗口。
        _RAW_LAYOUT_BY_RESULT.pop(result_id, None)

    return _evict


def _bbox_json(bbox) -> dict:
    """BoundingBox → 线格式（docling 坐标语义原样保留，coord_origin 显式携带）。"""
    return {
        "l": round(float(bbox.l), 3),
        "t": round(float(bbox.t), 3),
        "r": round(float(bbox.r), 3),
        "b": round(float(bbox.b), 3),
        "coord_origin": bbox.coord_origin.value,
    }


def _cluster_json(cluster, page_no: int) -> dict:
    """Heron 原始 cluster → 线格式（bbox/类别/置信度原样保留）。"""
    return {
        "clusterId": int(cluster.id),
        "pageNo": page_no,
        "label": cluster.label.value,
        "confidence": round(float(cluster.confidence), 4),
        "bbox": _bbox_json(cluster.bbox),
    }


def _snapshot_raw_layout(conv_res, pages) -> None:
    pending: list[tuple[int, list[dict]]] = []
    for page in pages:
        prediction = page.predictions.layout
        if prediction is None or not prediction.clusters:
            continue
        pending.append(
            (
                page.page_no,
                [_cluster_json(cluster, page.page_no) for cluster in prediction.clusters],
            )
        )
    if not pending:
        return
    with _RAW_LAYOUT_LOCK:
        entry = _RAW_LAYOUT_BY_RESULT.get(id(conv_res))
        if entry is None or entry[0]() is not conv_res:
            # 首次写入或陈旧条目（同 id 曾被已回收对象占用）：换新条目并绑定弱引用回调。
            entry = (weakref.ref(conv_res, _evict_raw_layout_snapshot(id(conv_res))), {})
            _RAW_LAYOUT_BY_RESULT[id(conv_res)] = entry
        for page_no, clusters in pending:
            entry[1][page_no] = clusters


class _RawLayoutCapture:
    """包装 layout 后处理模型：进入后处理前快照 Heron 原始预测。"""

    def __init__(self, inner: LayoutPostprocessingModel) -> None:
        self._inner = inner

    def __call__(self, conv_res, page_batch):
        pages = list(page_batch)
        try:
            _snapshot_raw_layout(conv_res, pages)
        except Exception:  # noqa: BLE001 快照失败不影响主转换流程（回退为无布局扩展）
            pass
        return self._inner(conv_res, pages)

    def __getattr__(self, name: str):
        return getattr(self._inner, name)


class ReadevaStandardPdfPipeline(StandardPdfPipeline):
    """StandardPdfPipeline + 原始布局预测快照（其余行为不变）。"""

    def __init__(self, pipeline_options) -> None:
        super().__init__(pipeline_options)
        inner = getattr(self, "layout_postprocessing_model", None)
        if isinstance(inner, LayoutPostprocessingModel):
            self.layout_postprocessing_model = _RawLayoutCapture(inner)


_CONVERTER = DocumentConverter(
    format_options={
        InputFormat.PDF: PdfFormatOption(
            pipeline_options=_PIPELINE_OPTIONS,
            pipeline_cls=ReadevaStandardPdfPipeline,
        ),
    }
)

# 解析默认走自动加速（device=auto）；线程池并发 2 与 Readeva 服务端默认并发
# （READEVA_PARSE_CONCURRENCY）对齐：同一进程共享已加载模型，内存不翻倍。
_EXECUTOR = ThreadPoolExecutor(
    max_workers=_CONFIG.max_workers,
    thread_name_prefix="docling",
)

# ---------------------------------------------------------------------------
# Issue #35：解析结果布局扩展（readeva_layout）。
# ---------------------------------------------------------------------------


def _page_heights(result) -> dict[int, float]:
    heights: dict[int, float] = {}
    for page in result.pages:
        if page.size is not None:
            heights[page.page_no] = float(page.size.height)
    return heights


def _final_clusters(result) -> dict[tuple[int, int], object]:
    """后处理后的最终 clusters（含 cell 归属结果），键 (page_no, cluster_id)。"""
    final: dict[tuple[int, int], object] = {}
    for page in result.pages:
        prediction = page.predictions.layout
        for cluster in prediction.clusters if prediction is not None else []:
            final[(page.page_no, int(cluster.id))] = cluster
    return final


def _cells_json(final, page_heights) -> list[dict]:
    """提取阶段行级文字单元：cell + 自身 bbox + 主归属 cluster。

    归属来源是 docling 版面后处理的格子归属结果（cluster.cells）。同一 cell 可能
    同时出现在子 cluster 与容器/包装 cluster（表格、图、表单容器）中——主归属取
    「bbox 面积最小的声明 cluster」（最具体的区域）；面积相同按 cluster id 稳定排序。
    """
    claims: dict[tuple[int, int], list[tuple[float, int, object]]] = {}
    for (page_no, cluster_id), cluster in final.items():
        bbox = cluster.bbox
        area = float(bbox.area()) if bbox is not None else 0.0
        for cell in cluster.cells:
            claims.setdefault((page_no, int(cell.index)), []).append((area, cluster_id, cell))
    cells: list[dict] = []
    for (page_no, index), cell_claims in claims.items():
        cell_claims.sort(key=lambda item: (item[0], item[1]))
        _, primary_cluster_id, cell = cell_claims[0]
        text = cell.text or ""
        if not text.strip():
            continue
        cells.append(
            {
                "index": index,
                "pageNo": page_no,
                "text": text,
                "bbox": _bbox_json(cell.rect.to_bounding_box()),
                "confidence": round(float(getattr(cell, "confidence", 1.0) or 1.0), 4),
                "primaryClusterId": primary_cluster_id,
            }
        )
    cells.sort(key=lambda item: (item["pageNo"], item["index"]))
    return cells


def _walk_json_refs(children: list, json_doc: dict, visit) -> None:
    """按 body 树序遍历条目引用（组与列表递归；与 Node 适配层的阅读顺序遍历一致）。"""
    for child in children or []:
        ref = child.get("$ref") if isinstance(child, dict) else None
        if not isinstance(ref, str) or not ref.startswith("#/"):
            continue
        parts = ref[2:].split("/")
        kind, index = parts[0], parts[1] if len(parts) > 1 else None
        container = json_doc.get(kind)
        item = (
            container[int(index)]
            if isinstance(container, list) and index is not None and index.isdigit()
            else None
        )
        if not isinstance(item, dict):
            continue
        visit(ref, item)
        if kind == "groups" or item.get("label") in {"list", "section", "group"}:
            _walk_json_refs(item.get("children"), json_doc, visit)


def _item_cluster_mapping(json_doc: dict, final, page_heights) -> list[dict]:
    """文档条目（阅读顺序）→ 最终 cluster 归属映射。

    DoclingDocument 条目的 prov bbox 即其后处理 cluster bbox（按页面高度转到
    BOTTOMLEFT），据此以「页码 + 收紧后的 bbox（圆整比较）」回配 cluster id；
    同 bbox 多 cluster 时按 (label 一致, 面积小, id 小) 稳定择一。
    """
    index_by_page: dict[int, dict[tuple, list[tuple[str, float, int]]]] = {}
    for (page_no, cluster_id), cluster in final.items():
        height = page_heights.get(page_no)
        if height is None:
            continue
        bbox = cluster.bbox.to_bottom_left_origin(height)
        key = (
            round(float(bbox.l), 2),
            round(float(bbox.t), 2),
            round(float(bbox.r), 2),
            round(float(bbox.b), 2),
        )
        label = cluster.label.value
        area = float(bbox.area())
        index_by_page.setdefault(page_no, {}).setdefault(key, []).append((label, area, cluster_id))
    for page_index in index_by_page.values():
        for candidates in page_index.values():
            candidates.sort(key=lambda item: (item[2],))  # id 稳定序兜底

    mapping: list[dict] = []
    seen_refs: set[str] = set()

    def visit(ref: str, item: dict) -> None:
        if ref in seen_refs:
            return
        prov = item.get("prov")
        if not isinstance(prov, list) or not prov:
            return
        first = prov[0]
        bbox = first.get("bbox")
        page_no = first.get("page_no")
        if not isinstance(bbox, dict) or not isinstance(page_no, int):
            return
        key = (
            round(float(bbox.get("l")), 2),
            round(float(bbox.get("t")), 2),
            round(float(bbox.get("r")), 2),
            round(float(bbox.get("b")), 2),
        )
        page_index = index_by_page.get(page_no)
        if not page_index:
            return
        candidates = page_index.get(key)
        if not candidates:
            return
        label = item.get("label")
        matching = [cid for (lbl, _, cid) in candidates if lbl == label]
        cluster_id = matching[0] if matching else candidates[0][2]
        seen_refs.add(ref)
        mapping.append({"ref": ref, "clusterId": cluster_id})

    _walk_json_refs(json_doc.get("body", {}).get("children"), json_doc, visit)
    # furniture 条目不在 body 树内：单独遍历容器数组（页眉/页脚等，区域树需要其归属）。
    for kind in ("texts", "tables", "pictures"):
        for index, item in enumerate(json_doc.get(kind) or []):
            if isinstance(item, dict) and item.get("content_layer") == "furniture":
                visit(f"#/{kind}/{index}", item)
    return mapping


def _layout_extension(result, json_doc: dict) -> dict:
    """构造 readeva_layout：原始区域 + 行级文字单元 + 条目归属映射。"""
    with _RAW_LAYOUT_LOCK:
        entry = _RAW_LAYOUT_BY_RESULT.pop(id(result), None)
    # 弱引用仍指向同一 result 才可信：防对象回收后 id 复用误读陈旧快照（B1）。
    raw_by_page = entry[1] if entry is not None and entry[0]() is result else None
    raw_by_page = raw_by_page or {}
    regions: list[dict] = []
    for page in sorted(raw_by_page.keys()):
        regions.extend(sorted(raw_by_page[page], key=lambda item: item["clusterId"]))
    final = _final_clusters(result)
    page_heights = _page_heights(result)
    return {
        "regions": regions,
        "cells": _cells_json(final, page_heights),
        "itemClusters": _item_cluster_mapping(json_doc, final, page_heights),
    }


# 有界任务表：防止含 images_scale=2.0 base64 PNG 的 json_content 永久滞留导致内存无限增长。
# （Issue #35 布局扩展只增改 json_content 内的 readeva_layout 键，仍走同一有界存储。）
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
    result = None
    try:
        stream = DocumentStream(name=filename, stream=io.BytesIO(payload))
        result = _CONVERTER.convert(stream)
        if result.status not in _SUCCESS_STATUSES:
            _TASKS.mark_failure(
                task_id,
                [{"kind": "conversion", "message": str(result.status)}],
            )
            return
        json_content = result.document.export_to_dict()
        try:
            # Issue #35 布局扩展：Heron 原始预测 + 行级文字单元 + 条目归属。
            # 扩展失败不影响主结果（旧契约继续成立）。
            json_content["readeva_layout"] = _layout_extension(result, json_content)
        except Exception as exc:  # noqa: BLE001
            print(f"readeva_layout extension failed: {exc}")
        _TASKS.mark_success(task_id, json_content)
    except Exception as exc:  # noqa: BLE001 转换异常统一进入任务失败状态
        _TASKS.mark_failure(task_id, [{"kind": "internal", "message": str(exc)}])
    finally:
        if result is not None:
            with _RAW_LAYOUT_LOCK:
                _RAW_LAYOUT_BY_RESULT.pop(id(result), None)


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
