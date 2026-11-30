import { RENDER_EVENT } from './pdf-viewer.js';

const CSS_ESCAPE_SUPPORTED = typeof CSS !== 'undefined' && typeof CSS.escape === 'function';

function escapeSelector(value) {
  return CSS_ESCAPE_SUPPORTED ? CSS.escape(value) : (value ?? '').replace(/"/g, '\\"');
}

/** 校验 bbox 数值有效性：四个坐标必须为有限数字。 */
function validBboxNumbers(bbox) {
  return (
    bbox &&
    [bbox.l, bbox.t, bbox.r, bbox.b].every((v) => typeof v === 'number' && Number.isFinite(v))
  );
}

/**
 * 实验台原页覆盖层（Issue #30，独立组件）。
 *
 * 按检查项（最终内容块 / 底层文字单元）的 bbox 在原页 canvas 上叠加**带编号**的
 * 定位框，点击选中并回调 onSelect；位置换算与阅读器双向联动（Issue #4）同一口径：
 * canvas CSS 尺寸 ÷ 页面点尺寸，coordOrigin=BOTTOMLEFT 按页面点高度翻转后映射到
 * 顶部原点（真实 Docling 输出坐标原点全为 BOTTOMLEFT）。
 *
 * 组件零耦合：位置几何来自 PdfViewer 的 pdf-rendered 事件，检查项列表由宿主
 * （workbench.js）在运行结果/层级切换时提供；选中态由宿主持有并回写。
 */
export class WorkbenchOverlay {
  constructor({ viewer, canvas, overlay, onSelect }) {
    this.viewer = viewer;
    this.canvas = canvas;
    this.overlay = overlay;
    this.onSelect = onSelect;

    // 最近一次渲染几何：{ page, zoom, pointWidth, pointHeight }（PDF 点尺寸）。
    this.geometry = null;
    this.items = []; // 当前覆盖项 [{ id, number, bbox }]
    this.selectedId = null;
    this.hoverId = null;

    this.onPdfRendered = (event) => {
      this.geometry = { ...event.detail };
      this.rebuild();
    };
    this.onOverlayClick = (event) => {
      const box = event.target?.closest?.('.wb-box');
      if (box) this.onSelect?.(box.dataset.itemId ?? null);
    };
    this.onOverlayOver = (event) => {
      const box = event.target?.closest?.('.wb-box');
      this.setHover(box?.dataset.itemId ?? null);
    };
    this.onOverlayLeave = () => this.setHover(null);
  }

  attach() {
    this.viewer.addEventListener(RENDER_EVENT, this.onPdfRendered);
    this.overlay.addEventListener('click', this.onOverlayClick);
    this.overlay.addEventListener('mouseover', this.onOverlayOver);
    this.overlay.addEventListener('mouseleave', this.onOverlayLeave);
  }

  detach() {
    this.viewer.removeEventListener(RENDER_EVENT, this.onPdfRendered);
    this.overlay.removeEventListener('click', this.onOverlayClick);
    this.overlay.removeEventListener('mouseover', this.onOverlayOver);
    this.overlay.removeEventListener('mouseleave', this.onOverlayLeave);
  }

  /**
   * bbox（PDF 坐标）→ canvas 渲染坐标（CSS 像素）。
   * 以 canvas 实际显示尺寸 / 页面点尺寸为换算系数，天然跟随缩放与取整；
   * 无效（坐标非法、零尺寸、完全出页）返回 null。
   */
  bboxToRect(bbox, cssWidth, cssHeight) {
    if (!validBboxNumbers(bbox)) return null;
    const { pointWidth, pointHeight } = this.geometry ?? {};
    if (!(pointWidth > 0 && pointHeight > 0)) return null;
    if (!(cssWidth > 0 && cssHeight > 0)) return null;
    const fx = cssWidth / pointWidth;
    const fy = cssHeight / pointHeight;

    let left = bbox.l * fx;
    let top;
    let height;
    if (bbox.coordOrigin === 'BOTTOMLEFT') {
      // 底部原点：t 为上边缘（y 自下向上），换算为顶部原点。
      top = (pointHeight - bbox.t) * fy;
      height = (bbox.t - bbox.b) * fy;
    } else {
      // TOPLEFT（fixture 默认）与未声明坐标系同样按顶部原点处理。
      top = bbox.t * fy;
      height = (bbox.b - bbox.t) * fy;
    }
    const width = (bbox.r - bbox.l) * fx;
    if (!(width > 0 && height > 0)) return null;
    if (left >= cssWidth || top >= cssHeight || left + width <= 0 || top + height <= 0) {
      return null;
    }
    return { left, top, width, height };
  }

  /** 用新的检查项列表重建覆盖框（翻页/缩放/结果/层级变化时调用）。 */
  render(items) {
    this.items = items ?? [];
    this.rebuild();
  }

  rebuild() {
    this.overlay.replaceChildren();
    if (!this.geometry) return;
    const cssWidth = this.canvas.clientWidth;
    const cssHeight = this.canvas.clientHeight;
    for (const item of this.items) {
      const rect = this.bboxToRect(item.bbox, cssWidth, cssHeight);
      if (!rect) continue; // 缺位置/无效位置的项无覆盖框，文字检查不受影响
      const box = document.createElement('div');
      box.className = 'wb-box';
      box.dataset.itemId = item.id;
      box.dataset.itemNumber = String(item.number);
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
      // 编号徽标：关联原页与右侧检查面板。
      const badge = document.createElement('span');
      badge.className = 'wb-box-num';
      badge.textContent = String(item.number);
      box.append(badge);
      this.overlay.append(box);
    }
    if (this.selectedId) this.applySelectedClass(this.selectedId);
    if (this.hoverId) this.setHot(this.hoverId, true);
  }

  /* ---------------- 高亮 ---------------- */

  queryBox(id) {
    return this.overlay.querySelector(`.wb-box[data-item-id="${escapeSelector(id)}"]`);
  }

  setHot(id, on) {
    this.queryBox(id)?.classList.toggle('hot', on);
  }

  setHover(id) {
    if (this.hoverId === id) return;
    if (this.hoverId) this.setHot(this.hoverId, false);
    this.hoverId = id;
    if (id) this.setHot(id, true);
  }

  applySelectedClass(id) {
    if (!id) return;
    this.queryBox(id)?.classList.add('active');
  }

  /** 设置选中项（宿主持有选中状态，回写覆盖层高亮）。 */
  setSelected(id) {
    if (this.selectedId) {
      this.queryBox(this.selectedId)?.classList.remove('active');
    }
    this.selectedId = id;
    this.applySelectedClass(id);
  }

  /** 把指定覆盖框滚动进原页可视区（点击右侧列表项时定位原页）。 */
  scrollToItem(id) {
    const box = this.queryBox(id);
    if (!box) return false;
    const viewerRect = this.viewer.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    const targetTop =
      this.viewer.scrollTop + boxRect.top - viewerRect.top - (viewerRect.height - boxRect.height) / 2;
    const targetLeft =
      this.viewer.scrollLeft + boxRect.left - viewerRect.left - (viewerRect.width - boxRect.width) / 2;
    this.viewer.scrollTop = Math.max(0, targetTop);
    this.viewer.scrollLeft = Math.max(0, targetLeft);
    return true;
  }

  reset() {
    this.geometry = null;
    this.items = [];
    this.selectedId = null;
    this.hoverId = null;
    this.overlay.replaceChildren();
  }
}
