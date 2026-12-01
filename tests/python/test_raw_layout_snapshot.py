"""B1 回归测试：原始布局快照表 `_RAW_LAYOUT_BY_RESULT` 的生命周期绑定。

针对 R1 审查 B1（docling_service/main.py 快照表异常泄漏）：
- 转换中已写入快照后抛异常（result 保持 None）→ 条目必须收敛为 0；
- 对象回收后表自动缩小，无陈旧键残留；
- 正常成功路径仍注入 readeva_layout 且结束后残留为 0。

复用 test_main_smoke 的桩模式：不依赖真实 docling 网络/模型。
"""

from __future__ import annotations

import gc
import importlib
import sys
import unittest
import weakref
from unittest import mock

from test_main_smoke import _build_stub_modules


class _FakeOrigin:
    def __init__(self, value: str) -> None:
        self.value = value


class _FakeBbox:
    def __init__(
        self,
        left: float,
        top: float,
        right: float,
        bottom: float,
        origin: str = "TOPLEFT",
    ) -> None:
        self.l = left
        self.t = top
        self.r = right
        self.b = bottom
        self.coord_origin = _FakeOrigin(origin)

    def area(self) -> float:
        return (self.r - self.l) * abs(self.b - self.t)

    def to_bottom_left_origin(self, height: float) -> _FakeBbox:
        return _FakeBbox(self.l, height - self.b, self.r, height - self.t, "BOTTOMLEFT")


class _FakeCell:
    def __init__(self, index: int, text: str) -> None:
        self.index = index
        self.text = text
        self.rect = type(
            "R",
            (),
            {"to_bounding_box": staticmethod(lambda: _FakeBbox(0, 0, 1, 1))},
        )()


class _FakeCluster:
    def __init__(self, cid: int, label: str, confidence: float, bbox: _FakeBbox) -> None:
        self.id = cid
        self.label = _FakeOrigin(label)
        self.confidence = confidence
        self.bbox = bbox
        self.cells: list[_FakeCell] = []


class _FakeLayoutPrediction:
    def __init__(self, clusters: list[_FakeCluster]) -> None:
        self.clusters = clusters


class _FakePredictions:
    def __init__(self, layout: _FakeLayoutPrediction | None) -> None:
        self.layout = layout


class _FakePage:
    def __init__(self, page_no: int, clusters: list[_FakeCluster], size=None) -> None:
        self.page_no = page_no
        self.size = size
        layout = _FakeLayoutPrediction(clusters) if clusters is not None else None
        self.predictions = _FakePredictions(layout)


class _FakeDocument:
    def export_to_dict(self) -> dict:
        return {}


class _FakeConversionResult:
    """弱引用可用的轻量替身（真实 ConversionResult 已实测支持 weakref）。"""

    def __init__(self, pages: list[_FakePage], status=None) -> None:
        self.pages = pages
        self.status = status
        self.document = _FakeDocument()


class _ExplodingConverter:
    """convert() 先写快照再抛异常：复现 B1 的失败路径（result 保持 None）。

    注意不保留 conv 的任何引用——真实场景中 conv_res 只活在 docling convert()
    的栈帧里，异常展开即不可达（回收触发弱引用回调清理）。
    """

    def __init__(self, main_mod) -> None:
        self._main = main_mod

    def convert(self, stream):
        page = _FakePage(1, [_FakeCluster(1, "text", 0.9, _FakeBbox(0, 0, 100, 50))])
        conv = _FakeConversionResult(pages=[page], status=None)
        self._main._snapshot_raw_layout(conv, [page])
        raise RuntimeError("conversion exploded (B1 regression)")


class _FakeSuccessConverter:
    """convert() 写快照后返回成功结果：成功路径回归。"""

    def __init__(self, main_mod, status) -> None:
        self._main = main_mod
        self._status = status

    def convert(self, stream):
        page = _FakePage(1, [_FakeCluster(7, "text", 0.95, _FakeBbox(10, 20, 110, 70))])
        conv = _FakeConversionResult(pages=[page], status=self._status)
        self._main._snapshot_raw_layout(conv, [page])
        return conv


class RawLayoutSnapshotLifetimeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.stubs = _build_stub_modules()
        saved_main = sys.modules.pop("docling_service.main", None)

        def _restore() -> None:
            loaded = sys.modules.pop("docling_service.main", None)
            if loaded is not None and hasattr(loaded, "_EXECUTOR"):
                loaded._EXECUTOR.shutdown(wait=False)
            if saved_main is not None:
                sys.modules["docling_service.main"] = saved_main

        self.addCleanup(_restore)
        env_patch = mock.patch.dict("os.environ", {}, clear=True)
        mod_patch = mock.patch.dict(sys.modules, self.stubs)
        env_patch.start()
        mod_patch.start()
        self.addCleanup(env_patch.stop)
        self.addCleanup(mod_patch.stop)
        self.main = importlib.import_module("docling_service.main")

    def _new_task(self, task_id: str) -> None:
        self.main._TASKS.add(self.main.TaskRecord(task_id=task_id))

    def test_convert_failure_after_snapshot_leaves_no_entry(self) -> None:
        """B1 核心：快照写入后 convert() 抛异常（result is None）→ 残留 0。"""
        main = self.main
        original = main._CONVERTER
        main._CONVERTER = _ExplodingConverter(main)
        self.addCleanup(setattr, main, "_CONVERTER", original)

        self._new_task("b1-fail")
        main._convert("b1-fail", b"%PDF-fake", "failing.pdf")

        task = main._TASKS.get("b1-fail")
        self.assertIsNotNone(task)
        self.assertEqual(task.status, "failure")

        gc.collect()
        self.assertEqual(
            len(main._RAW_LAYOUT_BY_RESULT),
            0,
            f"snapshot entries leaked on failure path: {list(main._RAW_LAYOUT_BY_RESULT.keys())}",
        )

    def test_entry_evicted_when_result_object_is_collected(self) -> None:
        """弱引用生命周期：conv_res 被回收后表自动缩小，无陈旧键残留。"""
        main = self.main
        conv = _FakeConversionResult(
            pages=[_FakePage(1, [_FakeCluster(2, "picture", 0.8, _FakeBbox(0, 0, 10, 10))])],
            status=None,
        )
        main._snapshot_raw_layout(conv, conv.pages)
        self.assertEqual(len(main._RAW_LAYOUT_BY_RESULT), 1)

        del conv
        gc.collect()
        self.assertEqual(len(main._RAW_LAYOUT_BY_RESULT), 0)

    def test_convert_success_path_injects_layout_and_cleans(self) -> None:
        """成功路径行为不变：readeva_layout 注入同一有界存储，结束后残留 0。"""
        main = self.main
        status = self.stubs["docling.datamodel.base_models"].ConversionStatus.SUCCESS
        original = main._CONVERTER
        main._CONVERTER = _FakeSuccessConverter(main, status)
        self.addCleanup(setattr, main, "_CONVERTER", original)

        self._new_task("b1-ok")
        main._convert("b1-ok", b"%PDF-fake", "ok.pdf")

        task = main._TASKS.get("b1-ok")
        self.assertIsNotNone(task)
        self.assertEqual(task.status, "success")
        layout = task.json_content.get("readeva_layout")
        self.assertIsInstance(layout, dict)
        self.assertEqual(
            layout["regions"],
            [
                {
                    "clusterId": 7,
                    "pageNo": 1,
                    "label": "text",
                    "confidence": 0.95,
                    "bbox": {
                        "l": 10.0,
                        "t": 20.0,
                        "r": 110.0,
                        "b": 70.0,
                        "coord_origin": "TOPLEFT",
                    },
                }
            ],
        )

        self.assertEqual(len(main._RAW_LAYOUT_BY_RESULT), 0)

    def test_stale_identity_entry_is_replaced_not_reused(self) -> None:
        """id 复用防线：陈旧条目（ref 已死）不得被同 id 新对象复用或污染。"""
        main = self.main
        conv = _FakeConversionResult(
            pages=[_FakePage(1, [_FakeCluster(3, "table", 0.7, _FakeBbox(0, 0, 50, 50))])],
            status=None,
        )
        main._snapshot_raw_layout(conv, conv.pages)

        # 立即死亡 → ref() 为 None，模拟「同 id 曾被已回收对象占用」的陈旧条目。
        stale_ref = weakref.ref(_FakeConversionResult(pages=[], status=None))
        stale_json = {
            "clusterId": 9,
            "pageNo": 9,
            "label": "stale",
            "confidence": 0.0,
            "bbox": {},
        }
        stale_entry = {"9": [stale_json]}
        main._RAW_LAYOUT_BY_RESULT[id(conv)] = (stale_ref, stale_entry)

        page2 = _FakePage(2, [_FakeCluster(4, "text", 0.6, _FakeBbox(5, 5, 15, 15))])
        main._snapshot_raw_layout(conv, [page2])

        entry = main._RAW_LAYOUT_BY_RESULT[id(conv)]
        self.assertIs(entry[0](), conv)
        self.assertNotIn(9, entry[1])
        self.assertIn(2, entry[1])

        extension = main._layout_extension(conv, {})
        self.assertEqual([r["clusterId"] for r in extension["regions"]], [4])


if __name__ == "__main__":
    unittest.main()
