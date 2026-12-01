import { RENDER_EVENT } from './pdf-viewer.js';
import { BLOCKS_CHANGED_EVENT, LAYER_EXPAND_EVENT } from './parse-panel.js';
import { escapeSelector } from './dom-utils.js';

const TOAST_AUTO_HIDE_MS = 3000;

/** 校验 bbox 数值有效性：四个坐标必须为有限数字。 */
function validBboxNumbers(bbox) {
  return bbox && [bbox.l, bbox.t, bbox.r, bbox.b].every((v) => typeof v === 'number' && Number.isFinite(v));
}

/**
 * 定位对象（Issue #35 双层）：region（Heron 原始区域）/ text（行级文字单元）/
 * block（旧版内容块）。kind + id 唯一确定一个可高亮/可定位对象。
 */
function parseEntry(kind, id) {
  if (!id) return null;
  return { kind, id };
}

/**
 * 原页与解析内容双向联动（Issue #4 基础上扩展 Issue #35 双层定位）。
 *
 * - 原页覆盖层：按 bbox（PDF 坐标）叠加两层定位框——**区域层**（Heron 原始区域框）
 *   与**文字层**（行级文字单元框）；旧版解析成果回退单层内容块框；
 * - 覆盖框默认完全透明无边框（不遮挡阅读），仅悬浮（.hot）或选中（.active）时按需
 *   显现，且严格一对一：悬浮/选中文字单元只显文字框，悬浮/选中区域只显区域框；
 * - 命中优先级：文字框叠在区域框上层，重叠处点击命中文字；区域框未被文字覆盖的
 *   部分（含边框带）与右侧区域节点仍可定位区域整体；
 * - 悬浮仅互相高亮（.hot）；点击才滚动另一侧至对应对象（.active 选中态独占，
 *   选中对象强化高亮，鼠标移开不消失）；点击原页空白处或按 Escape（无弹层/
 *   工具条时）清除选中态；
 * - 折叠内容层（如默认折叠的 furniture）：原页热区照常悬浮；点击原页框先经
 *   DOM CustomEvent 请求解析面板展开该层再滚动定位（避免对 display:none 节点
 *   滚动失效）；
 * - 位置不可用：内容照常展示；悬浮静默；主动定位失败给 toast 提示，不打断阅读。
 *
 * 数据来源全部为 DOM（data-bbox / data-*-id）与渲染事件，组件间零耦合。
 */
export class PageLinkage {
  constructor({ viewer, canvas, overlay, panel, content, toast }) {
    this.viewer = viewer;
    this.canvas = canvas;
    this.overlay = overlay;
    this.panel = panel;
    this.content = content;
    this.toast = toast;

    // 最近一次渲染几何：{ page, zoom, pointWidth, pointHeight }（PDF 点尺寸）。
    this.geometry = null;
    this.activeEntry = null; // 主动选中的定位对象
    this.hoverEntry = null; // 当前悬浮双向高亮的定位对象
    this.toastTimer = 0;

    this.onPdfRendered = (event) => {
      this.geometry = { ...event.detail };
      // 缩放/翻页重绘只重算位置，保留已选中的对象（若其位置仍可用）。
      this.rebuildOverlay({ keepActive: true });
    };

    this.onBlocksChanged = () => {
      // 内容列表变化（清空或新结果）：选中态与提示随内容一起失效。
      this.activeEntry = null;
      this.hoverEntry = null;
      this.hideToast();
      this.rebuildOverlay({ keepActive: false });
    };

    this.onContentOver = (event) => {
      const target = event.target;
      const unit = target?.closest?.('.parse-text-unit');
      if (unit) {
        this.setHover(parseEntry('text', unit.dataset.textUnitId));
        return;
      }
      const region = target?.closest?.('.parse-region');
      if (region) {
        this.setHover(parseEntry('region', region.dataset.regionId));
        return;
      }
      const block = target?.closest?.('.parse-block');
      this.setHover(parseEntry('block', block?.dataset.blockId));
    };
    this.onContentLeave = () => this.setHover(null);

    this.onOverlayOver = (event) => {
      const target = event.target;
      // 命中优先级：文字框在上层；区域框/旧版块框在下层。
      const textBox = target?.closest?.('.page-text-box');
      if (textBox) {
        this.setHover(parseEntry('text', textBox.dataset.textUnitId));
        return;
      }
      const regionBox = target?.closest?.('.page-region-box');
      if (regionBox) {
        this.setHover(parseEntry('region', regionBox.dataset.regionId));
        return;
      }
      const blockBox = target?.closest?.('.page-block-box');
      this.setHover(parseEntry('block', blockBox?.dataset.blockId));
    };
    this.onOverlayLeave = () => this.setHover(null);

    this.onContentClick = (event) => {
      const target = event.target;
      const unit = target?.closest?.('.parse-text-unit');
      if (unit) {
        this.locateOnPage(parseEntry('text', unit.dataset.textUnitId), '该文字单元');
        return;
      }
      const region = target?.closest?.('.parse-region');
      if (region) {
        this.locateOnPage(parseEntry('region', region.dataset.regionId), '该区域');
        return;
      }
      const block = target?.closest?.('.parse-block');
      if (block) this.locateOnPage(parseEntry('block', block.dataset.blockId), '该内容块');
    };
    this.onOverlayClick = (event) => {
      const target = event.target;
      const textBox = target?.closest?.('.page-text-box');
      if (textBox) {
        this.locateOnPanel(parseEntry('text', textBox.dataset.textUnitId));
        return;
      }
      const regionBox = target?.closest?.('.page-region-box');
      if (regionBox) {
        this.locateOnPanel(parseEntry('region', regionBox.dataset.regionId));
        return;
      }
      const blockBox = target?.closest?.('.page-block-box');
      if (blockBox) this.locateOnPanel(parseEntry('block', blockBox.dataset.blockId));
    };
    // 点击 #viewer 空白处（未命中任何覆盖框）清除选中态；命中覆盖框的点击由
    // 覆盖层点击处理管理选中态，不属于空白处。
    this.onViewerClick = (event) => {
      const target = event.target;
      if (target?.closest?.('.page-region-box, .page-text-box, .page-block-box')) return;
      if (this.activeEntry) this.setActive(null);
    };
    // Escape 清除选中态：模态对话框或选词/翻译工具条打开时由既有弹层/工具条
    // 消费 Escape，不清除选中态（不误清、不冲突）。用 capture 阶段监听，先于
    // 工具条的冒泡监听执行，读到的是按键前的工具条状态（工具条监听器随后才隐藏它）。
    this.onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      const toolbar = document.querySelector('#selection-toolbar');
      if (toolbar && !toolbar.hidden) return;
      if (this.activeEntry) this.setActive(null);
    };
  }

  /** 绑定事件（阅读视图元素常驻 DOM，构造后绑定一次即可）。 */
  attach() {
    this.viewer.addEventListener(RENDER_EVENT, this.onPdfRendered);
    this.panel.addEventListener(BLOCKS_CHANGED_EVENT, this.onBlocksChanged);
    this.content.addEventListener('mouseover', this.onContentOver);
    this.content.addEventListener('mouseleave', this.onContentLeave);
    this.content.addEventListener('click', this.onContentClick);
    this.overlay.addEventListener('mouseover', this.onOverlayOver);
    this.overlay.addEventListener('mouseleave', this.onOverlayLeave);
    this.overlay.addEventListener('click', this.onOverlayClick);
    this.viewer.addEventListener('click', this.onViewerClick);
    document.addEventListener('keydown', this.onKeyDown, true);
  }

  /* ---------------- 覆盖层 ---------------- */

  /** bbox（PDF 坐标）→ canvas 渲染坐标（CSS 像素）；无效返回 null。 */
  bboxToRect(bbox, cssWidth, cssHeight) {
    if (!validBboxNumbers(bbox)) return null;
    const { pointWidth, pointHeight } = this.geometry ?? {};
    if (!(pointWidth > 0 && pointHeight > 0)) return null;
    if (!(cssWidth > 0 && cssHeight > 0)) return null;
    const fx = cssWidth / pointWidth;
    const fy = cssHeight / pointHeight;

    const left = bbox.l * fx;
    let top;
    let height;
    if (bbox.coordOrigin === 'BOTTOMLEFT') {
      // 底部原点：t 为上边缘（y 自下向上），换算为顶部原点。
      top = (pointHeight - bbox.t) * fy;
      height = (bbox.t - bbox.b) * fy;
    } else {
      // TOPLEFT（Docling 默认）与未声明坐标系同样按顶部原点处理。
      top = bbox.t * fy;
      height = (bbox.b - bbox.t) * fy;
    }
    const width = (bbox.r - bbox.l) * fx;
    if (!(width > 0 && height > 0)) return null;
    // 完全出页的框无定位意义；轻微越界的框保留，由覆盖层裁剪。
    if (left >= cssWidth || top >= cssHeight || left + width <= 0 || top + height <= 0) {
      return null;
    }
    return { left, top, width, height };
  }

  /**
   * 重建覆盖框：先区域层（Heron 原始框）后文字层（行级单元框），各层按面积
   * 从大到小追加（小框在后 → 同层内小框置于上层，重叠时命中更小对象）。
   * 旧版解析成果（无区域树）回退单层内容块框。
   */
  rebuildOverlay({ keepActive = false } = {}) {
    this.overlay.replaceChildren();
    if (!this.geometry) return;
    const cssWidth = this.canvas.clientWidth;
    const cssHeight = this.canvas.clientHeight;

    const appendBoxes = (selector, idAttr, className, idKey) => {
      const rects = [];
      for (const el of this.content.querySelectorAll(selector)) {
        let bbox;
        try {
          bbox = JSON.parse(el.dataset.bbox);
        } catch {
          continue; // 位置数据损坏按无位置处理（静默）
        }
        const rect = this.bboxToRect(bbox, cssWidth, cssHeight);
        if (!rect) continue;
        rects.push({ id: el.dataset[idAttr], rect });
      }
      rects.sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
      for (const { id, rect } of rects) {
        const box = document.createElement('div');
        box.className = className;
        box.dataset[idKey] = id ?? '';
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        this.overlay.append(box);
      }
    };

    // 区域层：Heron 原始区域框（蓝）；文字层：行级文字单元框（琥珀，更上层）。
    appendBoxes('.parse-region[data-bbox]', 'regionId', 'page-region-box', 'regionId');
    appendBoxes('.parse-text-unit[data-bbox]', 'textUnitId', 'page-text-box', 'textUnitId');
    // 旧版内容块框（区域树不存在时提供联动）。
    appendBoxes('.parse-block[data-bbox]', 'blockId', 'page-block-box', 'blockId');

    if (keepActive && this.activeEntry) {
      this.applyActiveClass(this.activeEntry);
    }
  }

  /* ---------------- 高亮 ---------------- */

  boxSelector(entry) {
    switch (entry?.kind) {
      case 'text':
        return `.page-text-box[data-text-unit-id="${escapeSelector(entry.id)}"]`;
      case 'region':
        return `.page-region-box[data-region-id="${escapeSelector(entry.id)}"]`;
      case 'block':
        return `.page-block-box[data-block-id="${escapeSelector(entry.id)}"]`;
      default:
        return null;
    }
  }

  panelSelector(entry) {
    switch (entry?.kind) {
      case 'text':
        return `.parse-text-unit[data-text-unit-id="${escapeSelector(entry.id)}"]`;
      case 'region':
        return `.parse-region[data-region-id="${escapeSelector(entry.id)}"]`;
      case 'block':
        return `.parse-block[data-block-id="${escapeSelector(entry.id)}"]`;
      default:
        return null;
    }
  }

  queryBox(entry) {
    const selector = this.boxSelector(entry);
    return selector ? this.overlay.querySelector(selector) : null;
  }

  queryPanelNode(entry) {
    const selector = this.panelSelector(entry);
    return selector ? this.content.querySelector(selector) : null;
  }

  setHot(entry, on) {
    const box = this.queryBox(entry);
    if (!box) return; // 无覆盖框（无可用位置）：悬浮静默，两侧都不高亮
    box.classList.toggle('hot', on);
    this.queryPanelNode(entry)?.classList.toggle('hot', on);
  }

  /** 悬浮高亮（双向）：无对应位置时静默，不做任何事；不滚动（验收 8）。 */
  setHover(entry) {
    const next = entry ?? null;
    if (this.hoverEntry?.kind === next?.kind && this.hoverEntry?.id === next?.id) return;
    if (this.hoverEntry) this.setHot(this.hoverEntry, false);
    this.hoverEntry = next;
    if (next) this.setHot(next, true);
  }

  applyActiveClass(entry) {
    if (!entry) return;
    this.queryPanelNode(entry)?.classList.add('active');
    this.queryBox(entry)?.classList.add('active');
  }

  setActive(entry) {
    if (this.activeEntry) {
      this.queryPanelNode(this.activeEntry)?.classList.remove('active');
      this.queryBox(this.activeEntry)?.classList.remove('active');
    }
    this.activeEntry = entry ?? null;
    this.applyActiveClass(this.activeEntry);
  }

  /* ---------------- 主动定位 ---------------- */

  /**
   * 把元素居中滚动到指定滚动容器内（直接设 scrollTop/scrollLeft）。
   * 不用 scrollIntoView：它可能连带滚动外层文档；且配合
   * #viewer 的 flex-start + margin auto 布局，左侧区域始终可达。
   */
  scrollToCenter(container, el) {
    const elRect = el.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const targetTop =
      container.scrollTop + elRect.top - containerRect.top - (containerRect.height - elRect.height) / 2;
    const targetLeft =
      container.scrollLeft + elRect.left - containerRect.left - (containerRect.width - elRect.width) / 2;
    container.scrollTop = Math.max(0, targetTop);
    container.scrollLeft = Math.max(0, targetLeft);
  }

  /** 点击右侧对象：定位原页对应区域；无可用位置时提示（不打断阅读）。 */
  locateOnPage(entry, label) {
    if (!entry) return;
    const box = this.queryBox(entry);
    if (!box) {
      this.showToast(`${label ?? '该对象'}没有可用位置，无法在原页上定位。`);
      return;
    }
    this.setActive(entry);
    this.scrollToCenter(this.viewer, box);
  }

  /** 点击原页覆盖框：定位右侧对应对象。 */
  locateOnPanel(entry) {
    if (!entry) return;
    const node = this.queryPanelNode(entry);
    if (!node) return; // 内容尚未就绪：静默
    // 节点在内容层内（如默认折叠的 furniture）时先请求解析面板展开该层，再滚动
    // 定位：display:none 的节点几何不可用，直接滚动会退化为回到顶部。展开是面板
    // 内部状态，经 DOM CustomEvent 请求（跨面板零耦合），面板自行同步展开状态。
    const layer = node.closest('.parse-layer');
    if (layer) {
      this.panel.dispatchEvent(
        new CustomEvent(LAYER_EXPAND_EVENT, { detail: { layer: layer.dataset.layer ?? '' } }),
      );
    }
    this.setActive(entry);
    this.scrollToCenter(this.content, node);
  }

  /* ---------------- 提示 ---------------- */

  showToast(text) {
    if (!this.toast) return;
    this.toast.textContent = text;
    this.toast.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.hideToast(), TOAST_AUTO_HIDE_MS);
  }

  hideToast() {
    clearTimeout(this.toastTimer);
    this.toastTimer = 0;
    if (this.toast) this.toast.hidden = true;
  }
}
