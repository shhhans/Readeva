import { BLOCKS_CHANGED_EVENT } from './parse-panel.js';

/**
 * 整词选择事件（Issue #55）：拖选/单击提交后在面板根上派发（跨面板零耦合），
 * detail 携带查询种类、词/选文文本、句子上下文、真实来源单元与文字范围、
 * 最后被选单元锚点及释放位置矩形（查询浮层据它靠近选区）。
 */
export const WORD_SELECTION_QUERY_EVENT = 'word-selection-query';

/**
 * 清除选区事件（Issue #55）：浮层关闭/上下文切换时由查询层在面板根上派发，
 * 选择引擎据此清除选中高亮与原生选区（组件间经 DOM CustomEvent 通信）。
 */
export const WORD_SELECTION_CLEAR_EVENT = 'word-selection-clear';

/** 轻微手抖阈值（像素）：按下后位移不超过该值按单击处理（不触发拖选）。 */
const JITTER_THRESHOLD_PX = 5;

/** 句子上下文（Issue #55）：取词所在单元文本中包含该词的句子（无终结符时为整行）。 */
function sentenceContaining(text, charStart) {
  const source = String(text ?? '');
  if (!source) return '';
  const pattern = /[.!?]+/g;
  let begin = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const end = match.index + match[0].length;
    if (charStart < end) return source.slice(begin, end);
    let next = end;
    while (next < source.length && /\s/.test(source[next])) next += 1;
    begin = next;
    pattern.lastIndex = next;
  }
  return source.slice(begin);
}

/** 单元/块来源 id：词 span 向上找文字单元（区域树）或内容块（旧版列表）。 */
function sourceIdOf(wordEl) {
  const unit = wordEl.closest('.parse-text-unit');
  if (unit?.dataset.textUnitId) return unit.dataset.textUnitId;
  return wordEl.closest('.parse-block')?.dataset.blockId ?? null;
}

/**
 * 来源范围单元 id（PR65 Fix1 容器级粒度）：范围偏移（data-q-start）相对具体文本
 * 容器，而旧版/未映射块内可含多个容器（列表 li / 表格 th·td）——若只用块 id，
 * 「块 id + 容器内偏移」无法区分同一块的不同容器，悬停会错亮首容器。因此：
 * - 多容器块（≥2 个 [data-q-text]）内的词 → 「块 id.容器序号」（如 b2.1）；
 * - 单容器块沿用块 id、文字单元沿用单元 id（与既有保存产物/成果包兼容）。
 * 插入锚点仍用 sourceIdOf（正文顺序最后来源单元，块级），与本粒度无关。
 */
function rangeUnitIdOf(wordEl) {
  const block = wordEl.closest('.parse-block');
  if (block?.dataset.blockId) {
    const root = wordEl.closest('[data-q-text]');
    const containers = block.querySelectorAll('[data-q-text]');
    if (root && containers.length > 1) {
      const index = Array.prototype.indexOf.call(containers, root);
      if (index >= 0) return `${block.dataset.blockId}.${index}`;
    }
    return block.dataset.blockId;
  }
  return sourceIdOf(wordEl);
}

/**
 * 右侧解析原文的整词选择引擎（Issue #55）：悬浮暖砂预览由 CSS :hover 完成（Issue #56 暖砂默认配色）；
 * 本引擎负责按下-拖动-释放的整词选择状态机：
 *
 * - 按下（左键、无修饰键）拦截在词 span 上：阻止浏览器原生拖选，开始交互；
 * - 位移超过手抖阈值进入拖选：起点词到当前悬停词按正文顺序暖砂预览（.q-preview），
 *   正反向等价（按 DOM 顺序统一为阅读顺序）；
 * - 释放：收集起点..释放词之间的全部词 span 提交——单词按单击查词，
 *   多词组合为一段连续选文触发一次整体翻译（保留词间原始标点与分隔，
 *   跳过结果块与操作控件文字：只有解析原文渲染词 span）；
 * - 提交后设置原生选区（词 span 范围，选文可正常复制）并高亮（.q-selected）；
 * - 内容重渲染（翻页/重解析/清空）或收到清除事件时作废交互与选区。
 *
 * 数据来源全部为 DOM（.q-word[data-q-start]、[data-q-text] 文本容器），
 * 与解析面板、查询浮层之间零直接耦合。
 */
export class WordSelection {
  constructor({ panel, content }) {
    this.panel = panel;
    this.content = content;
    /** 进行中的按下交互：{ startWord, startX, startY, dragging, lastWord, preview[] } */
    this.interaction = null;
    /** 当前提交的选区（正文顺序词 span 列表）。 */
    this.selectedWords = [];
    this.onMouseDown = this.onMouseDown.bind(this);
    this.onMouseMove = this.onMouseMove.bind(this);
    this.onMouseUp = this.onMouseUp.bind(this);
    this.onBlocksChanged = this.onBlocksChanged.bind(this);
    this.onClearRequest = this.onClearRequest.bind(this);
  }

  attach() {
    this.content.addEventListener('mousedown', this.onMouseDown);
    this.panel.addEventListener(BLOCKS_CHANGED_EVENT, this.onBlocksChanged);
    this.panel.addEventListener(WORD_SELECTION_CLEAR_EVENT, this.onClearRequest);
  }

  reset() {
    this.cancelInteraction();
    this.clearSelection();
  }

  /* ---------------- 事件 ---------------- */

  onBlocksChanged() {
    // 内容重渲染（翻页/重解析/清空）：进行中交互与旧选区一起作废。
    this.cancelInteraction();
    this.clearSelection();
  }

  onClearRequest() {
    this.cancelInteraction();
    this.clearSelection();
  }

  onMouseDown(event) {
    if (event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const word = event.target?.closest?.('.q-word');
    if (!word || !this.content.contains(word)) return;
    // 阻止浏览器原生拖选：拖选预览由本引擎按整词渲染（暖砂系）。
    event.preventDefault();
    this.clearSelection();
    this.cancelInteraction();
    this.interaction = {
      startWord: word,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      lastWord: word,
      preview: [],
    };
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('mouseup', this.onMouseUp);
  }

  onMouseMove(event) {
    const it = this.interaction;
    if (!it) return;
    if (!it.dragging) {
      const distance = Math.hypot(event.clientX - it.startX, event.clientY - it.startY);
      if (distance <= JITTER_THRESHOLD_PX) return; // 轻微手抖：仍按单击处理
      it.dragging = true;
    }
    const hovered = this.wordAt(event.clientX, event.clientY);
    if (hovered && hovered !== it.lastWord) {
      it.lastWord = hovered;
      this.renderPreview(it);
    }
  }

  onMouseUp(event) {
    const it = this.interaction;
    if (!it) return;
    const dragged = it.dragging;
    const releaseWord = this.wordAt(event.clientX, event.clientY) ?? it.lastWord;
    this.cancelInteraction();
    if (!dragged) {
      // 未越过手抖阈值一律按单击：只查起点词——即使释放点落在相邻词边缘
      //（轻微手抖仍是单击，不按释放位置的跨词范围误判为翻译，Issue #55 AC2）。
      this.commit([it.startWord], it.startWord, false);
      return;
    }
    const words = this.wordRange(it.startWord, releaseWord);
    if (words.length === 0) return;
    // 实际拖动（越过阈值）释放即整体翻译（按起点..释放词的正文顺序组合）。
    this.commit(words, releaseWord, true);
  }

  /* ---------------- 词集合与渲染 ---------------- */

  wordAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const word = el?.closest?.('.q-word');
    return word && this.content.contains(word) ? word : null;
  }

  /** 正文顺序收集 first..last 之间的词 span（正反向拖选统一为阅读顺序）。 */
  wordRange(startWord, endWord) {
    if (!startWord || !endWord || !startWord.isConnected || !endWord.isConnected) return [];
    if (startWord === endWord) return [startWord];
    const forward = Boolean(startWord.compareDocumentPosition(endWord) & Node.DOCUMENT_POSITION_FOLLOWING);
    const first = forward ? startWord : endWord;
    const last = forward ? endWord : startWord;
    const words = [];
    const walker = document.createTreeWalker(this.content, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) =>
        node.classList?.contains('q-word') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
    });
    let collecting = false;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node === first) {
        collecting = true;
        words.push(node);
        continue;
      }
      if (node === last) {
        if (collecting) words.push(node);
        break;
      }
      if (collecting) words.push(node);
    }
    return words;
  }

  renderPreview(it) {
    for (const el of it.preview) el.classList.remove('q-preview');
    it.preview = this.wordRange(it.startWord, it.lastWord);
    for (const el of it.preview) el.classList.add('q-preview');
  }

  cancelInteraction() {
    if (!this.interaction) return;
    document.removeEventListener('mousemove', this.onMouseMove);
    document.removeEventListener('mouseup', this.onMouseUp);
    for (const el of this.interaction.preview) el.classList.remove('q-preview');
    this.interaction = null;
  }

  clearSelection() {
    for (const el of this.selectedWords) el.classList.remove('q-selected');
    this.selectedWords = [];
    window.getSelection()?.removeAllRanges();
  }

  /** 提交选区：高亮 + 原生选区（可复制）+ 派发查询事件。 */
  commit(words, releaseWord, dragged) {
    this.selectedWords = words;
    for (const el of words) el.classList.add('q-selected');
    // 原生选区覆盖选文范围：选文可正常复制（Ctrl+C；跨单元由浏览器按块插换行）。
    // 跨容器选文的查询文本由词 span 组合（不混入结果块/控件文字）；原生复制为单个
    // 连续 Range（Chromium 不支持多 Range 选区），跨容器时包含中间非词内容——与
    // 既有 #55 跨块行为一致，查询纯度由组合文本保证。
    const selection = window.getSelection();
    const last = words[words.length - 1];
    const range = document.createRange();
    range.setStart(words[0], 0);
    range.setEnd(last, last.childNodes.length);
    selection?.removeAllRanges();
    selection?.addRange(range);

    const detail = this.buildDetail(words, releaseWord, dragged);
    this.panel.dispatchEvent(new CustomEvent(WORD_SELECTION_QUERY_EVENT, { bubbles: true, detail }));
  }

  /**
   * 查询事件 detail：按文本容器（[data-q-text]）分组还原真实来源单元与文字范围——
   * 同一容器内连续词取「首词起点..末词终点」的原文子串（保留词间标点与分隔），
   * 跨容器按正文顺序以空格拼接；记录最后被选单元锚点（跨单元选文的插入锚点）。
   */
  buildDetail(words, releaseWord, dragged) {
    const groups = [];
    for (const word of words) {
      const root = word.closest('[data-q-text]') ?? word.parentElement;
      const group = groups[groups.length - 1];
      if (group && group.root === root) group.words.push(word);
      else groups.push({ root, words: [word] });
    }
    const segments = [];
    const ranges = [];
    for (const group of groups) {
      const full = group.root.textContent ?? '';
      const first = group.words[0];
      const last = group.words[group.words.length - 1];
      const start = Number(first.dataset.qStart ?? 0);
      const end = Number(last.dataset.qStart ?? start) + (last.textContent?.length ?? 0);
      segments.push(full.slice(start, end));
      ranges.push({
        unitId: rangeUnitIdOf(first),
        textStart: start,
        textEnd: end,
        words: group.words.map((el) => ({ text: el.textContent, start: Number(el.dataset.qStart ?? 0) })),
      });
    }
    const text = segments.join(' ').replace(/\s+/g, ' ').trim();
    // 查询种类按实际拖动语义判定：未越过阈值 = 单击查词（此时 words 恒为起点词），
    // 实际拖动 = 整体翻译（与词数无关，拖动覆盖单一词也是对该选文的翻译）。
    const isLookup = !dragged;
    const anchorWord = isLookup ? words[0] : releaseWord;
    const anchorRect = anchorWord?.getBoundingClientRect() ?? null;
    const wordEl = words[0];
    const wordStart = Number(wordEl.dataset.qStart ?? 0);
    const wordRoot = wordEl.closest('[data-q-text]') ?? wordEl.parentElement;
    const unitIds = [...new Set(ranges.map((range) => range.unitId).filter(Boolean))];
    return {
      kind: isLookup ? 'lookup' : 'translate',
      dragged: Boolean(dragged),
      // 查词：单词原文 + 所在句子上下文；翻译：按正文顺序组合的连续选文。
      word: isLookup ? wordEl.textContent : '',
      context: isLookup ? sentenceContaining(wordRoot?.textContent, wordStart) : '',
      text: isLookup ? '' : text,
      // 真实来源单元、文字范围与最后被选单元锚点（后续保存/高亮依赖的关联信息）。
      unitIds,
      anchorUnitId: sourceIdOf(words[words.length - 1]),
      ranges,
      // 释放位置（靠近选区开浮层用）：释放词的视口矩形。
      rect: anchorRect
        ? { left: anchorRect.left, top: anchorRect.top, right: anchorRect.right, bottom: anchorRect.bottom }
        : null,
    };
  }
}
