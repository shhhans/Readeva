import {
  fetchTranslateService,
  requestSelectionPreview,
  requestWordLookup,
  requestSaveWordNote,
  requestVocabularyDiscover,
  requestVocabularyCollect,
  requestKeepCandidate,
  recordVocabularyShown,
} from './api.js';
import {
  DEFAULT_TARGET_LANGUAGE,
  LANGUAGE_LABELS,
  renderMultilineText,
  truncatePreview,
} from './dom-utils.js';
import { EXPRESSION_TYPE_LABELS, VOCABULARY_UNCONFIGURED } from './vocabulary-shared.js';
import { BLOCKS_CHANGED_EVENT } from './parse-panel.js';
import { WORD_NOTE_SAVED_EVENT } from './word-notes.js';
import { WORD_SELECTION_CLEAR_EVENT, WORD_SELECTION_QUERY_EVENT } from './word-selection.js';

/** 浮层与视口边缘的最小间距（像素）。 */
const POPOVER_MARGIN_PX = 8;

/**
 * 考试标签 → 展示文案（ECDICT tag 字段，空格分割）。
 */
const TAG_LABELS = {
  zk: '中考',
  gk: '高考',
  cet4: '四级',
  cet6: '六级',
  ky: '考研',
  toefl: '托福',
  ielts: '雅思',
  gre: 'GRE',
};

/**
 * ECDICT exchange 字段类型 → 展示文案。
 * 格式为 “p:did/d:done/i:doing/3:does” 的斜杠分割项目。
 */
const EXCHANGE_LABELS = {
  p: '过去式',
  d: '过去分词',
  i: '现在分词',
  3: '第三人称单数',
  r: '比较级',
  t: '最高级',
  s: '复数',
  0: '词根',
};

/** 词性占比（pos 形如 n:8/v:2）→ 「名 8% · 动 2%」。 */
const POS_LABELS = {
  n: '名',
  v: '动',
  a: '形',
  adv: '副',
  prep: '介',
  conj: '连',
  pron: '代',
  num: '数',
  int: '感叹',
};

/** 无归因信息时的静态页脚文案（词典未准备/查询失败时降级到它）。 */
const STATIC_ATTRIBUTION_TEXT = '释义来自本地 ECDICT 词典（MIT License）· 离线查询';

/** 词条/表达类型 → 展示文案（Issue #85 个人词典 mock 词典 expressionType）。 */

function formatPos(raw) {
  if (!raw || !/^[a-z0-9]+:/i.test(raw)) return null;
  const parts = raw
    .split('/')
    .map((seg) => {
      const match = /^([a-z0-9]+):(\d+)$/i.exec(seg.trim());
      if (!match) return null;
      const label = POS_LABELS[match[1].toLowerCase()] ?? match[1];
      return `${label} ${match[2]}%`;
    })
    .filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

function formatExchange(raw) {
  if (!raw) return [];
  return raw
    .split('/')
    .map((seg) => {
      const index = seg.indexOf(':');
      if (index <= 0) return null;
      const kind = seg.slice(0, index).trim();
      const word = seg.slice(index + 1).trim();
      if (!word) return null;
      const label = EXCHANGE_LABELS[kind] ?? kind;
      return `${label} ${word}`;
    })
    .filter(Boolean);
}

/** 渲染按 “\n” 分行的纯文本行（无 HTML 注入；共享实现在 dom-utils.js）。 */
const renderLines = renderMultilineText;

/**
 * 保存产物的结果内容（Issue #56）：成功查词结果的释义文本——词典命中取「释义 +
 * 英释」按行组合，LLM 解释取解释文本。该文本即产物结果内容（参与服务端内容身
 * 份计算）；无法取得结果文本时返回空串（不提供保存入口）。
 */
function composeNoteResultText(payload) {
  if (!payload) return '';
  if (payload.source === 'dictionary') {
    const entry = payload.entry ?? {};
    return [entry.translation, entry.definition]
      .filter((part) => typeof part === 'string' && part.trim())
      .join('\n');
  }
  if (payload.source === 'llm') {
    return typeof payload.explanation === 'string' ? payload.explanation.trim() : '';
  }
  return '';
}

/**
 * 查询浮层（Issue #55）：查词与选文翻译共用的临时结果窗口。
 *
 * - 靠近释放位置、受可视区域约束（上下放不下时贴边），长结果在浮层内滚动；
 * - 加载、成功（词典词条 / LLM 解释 / 选文译文）、失败与重试在同一浮层呈现；
 * - 结果文字普通选择复制；浮层内非结果区域按下不破坏当前选区（保持选区）；
 * - 每次新选择替换浮层内容（复用同一浮层，只显示最新查询）；
 * - 迟到响应隔离：关闭浮层、翻页、切文档、解析替换都会作废在途请求的令牌，
 *   旧响应不重开浮层、不覆盖新结果、不污染当前状态；
 * - 会话缓存：仅当前文档本次打开期间有效，按查询类型、原文、句子上下文、
 *   解析身份与影响结果的配置（目标语言/引擎模型）完整匹配复用；失败不作成功
 *   缓存；切文档/重开文档后缓存结束生命周期；
 * - 临时查询：查词与翻译预览不产生持久阅读产物、不插入保存结果块；成功的查询结果
 *   可显式保存为持久产物（Issue #56 单词释义「保存释义」；Issue #57 选文译文
 *   「保存译文」，经面板根事件交由保存产物组件就地挂载/定位；保存失败可重试）。
 *
 * 与选择引擎经面板根上的 DOM CustomEvent 通信（WORD_SELECTION_QUERY_EVENT /
 * WORD_SELECTION_CLEAR_EVENT），组件零直接耦合。
 */
export class SelectionQuery {
  constructor({ panel, content, popover }) {
    this.panel = panel;
    this.content = content;
    this.popover = popover;
    this.el = {
      kind: popover.querySelector('#qp-kind'),
      source: popover.querySelector('#qp-source'),
      close: popover.querySelector('#qp-close'),
      body: popover.querySelector('#qp-body'),
      note: popover.querySelector('#qp-note'),
      status: popover.querySelector('#qp-status'),
      retry: popover.querySelector('#qp-retry'),
      result: popover.querySelector('#qp-result'),
      vocab: popover.querySelector('#qp-vocab'),
      footer: popover.querySelector('#qp-footer'),
      save: popover.querySelector('#qp-save'),
      saveStatus: popover.querySelector('#qp-save-status'),
    };
    this.docId = null;
    this.page = null;
    this.parseId = null;
    /** 缓存代数令牌：开新查询/关闭/上下文切换时递增，旧响应据此作废。 */
    this.token = 0;
    this.open = false;
    /** 当前查询描述（重试复用）。 */
    this.current = null;
    /** 会话缓存（当前文档本次打开期间有效）：cacheKey → 成功响应载荷。 */
    this.cache = new Map();
    /** 词汇发现会话缓存（Issue #85）：vocabCacheKey → 成功发现载荷。 */
    this.vocabCache = new Map();
    /** 引擎模型名（影响 LLM 结果的配置，参与缓存键）。 */
    this.modelName = null;
    this.onQuery = this.onQuery.bind(this);
    this.onBlocksChanged = this.onBlocksChanged.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onDocumentMouseDown = this.onDocumentMouseDown.bind(this);
    this.onPopoverMouseDown = this.onPopoverMouseDown.bind(this);
    this.onContentScroll = this.onContentScroll.bind(this);
  }

  attach() {
    this.panel.addEventListener(WORD_SELECTION_QUERY_EVENT, this.onQuery);
    this.panel.addEventListener(BLOCKS_CHANGED_EVENT, this.onBlocksChanged);
    document.addEventListener('keydown', this.onKeyDown);
    // 捕获阶段：任何浮层外的按下（空白/控件/解析原文）先关闭浮层并清除选区，
    // 再由目标自身处理器继续（如选择引擎开始下一次选择）。
    document.addEventListener('mousedown', this.onDocumentMouseDown, true);
    this.popover.addEventListener('mousedown', this.onPopoverMouseDown);
    // 内容列表滚动后浮层偏离选区：随滚动关闭（浮层内滚动不受影响）。
    this.content.addEventListener('scroll', this.onContentScroll, { passive: true });
    this.el.close.addEventListener('click', () => this.close());
    this.el.retry.addEventListener('click', () => this.retry());
    this.el.save.addEventListener('click', () => this.saveCurrent().catch(() => {}));
  }

  reset() {
    // 文档关闭/重开：临时查询缓存结束生命周期。
    this.cache.clear();
    this.vocabCache.clear();
    this.invalidate();
    this.docId = null;
    this.page = null;
    this.parseId = null;
  }

  /* ---------------- 上下文与令牌 ---------------- */

  onBlocksChanged(event) {
    const detail = event?.detail ?? {};
    const docId = typeof detail.docId === 'string' ? detail.docId : null;
    const page = Number.isInteger(detail.page) ? detail.page : null;
    if (docId !== this.docId) {
      // 切换文档/重开文档：缓存结束本次打开生命周期，浮层与在途响应作废。
      this.cache.clear();
      this.invalidate();
    } else if (page !== this.page || detail.parseId !== this.parseId) {
      // 翻页/解析替换：旧响应不得重开或污染浮层；缓存保留（仍属本次打开）。
      this.invalidate();
    }
    this.docId = docId;
    this.page = page;
    this.parseId = typeof detail.parseId === 'string' && detail.parseId ? detail.parseId : null;
  }

  /** 作废在途响应并关闭浮层（不清缓存）。 */
  invalidate() {
    this.token += 1;
    this.current = null;
    this.open = false;
    this.popover.hidden = true;
  }

  /* ---------------- 浮层内交互 ---------------- */

  onKeyDown(event) {
    if (event.key !== 'Escape' || !this.open) return;
    // Esc 关闭浮层并清除选中高亮； linkage 的选中态清除由下一次 Esc 处理。
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }

  onDocumentMouseDown(event) {
    if (!this.open) return;
    if (event.target instanceof Node && this.popover.contains(event.target)) return;
    this.close();
  }

  /** 浮层内按下：非结果文字区域保持原生选区（进入浮层查看时选区不丢）。 */
  onPopoverMouseDown(event) {
    if (event.target.closest('#qp-result')) return; // 结果文字可普通选择复制
    event.preventDefault();
  }

  onContentScroll() {
    if (this.open && performance.now() >= (this.suppressScrollUntil ?? 0)) this.close();
  }

  /** 关闭浮层并清除选中高亮（经清除事件通知选择引擎）。 */
  close() {
    if (this.open) {
      this.token += 1;
      this.open = false;
      this.current = null;
      this.popover.hidden = true;
    }
    this.panel.dispatchEvent(new CustomEvent(WORD_SELECTION_CLEAR_EVENT));
  }

  /* ---------------- 查询生命周期 ---------------- */

  async onQuery(event) {
    const detail = event?.detail ?? {};
    if (!this.docId || this.page == null || !this.parseId) return;
    const descriptor = {
      kind: detail.kind === 'translate' ? 'translate' : 'lookup',
      word: typeof detail.word === 'string' ? detail.word : '',
      context: typeof detail.context === 'string' ? detail.context : '',
      text: typeof detail.text === 'string' ? detail.text : '',
      rect: detail.rect ?? null,
      // 真实来源单元与文字范围（Issue #56 显式保存的来源关联；位置不参与产物身份）。
      unitIds: Array.isArray(detail.unitIds) ? detail.unitIds : [],
      anchorUnitId: typeof detail.anchorUnitId === 'string' ? detail.anchorUnitId : '',
      ranges: Array.isArray(detail.ranges) ? detail.ranges : [],
    };
    // 新选择替换旧结果：作废在途响应，重开浮层为加载态。
    this.token += 1;
    const token = this.token;
    this.open = true;
    this.current = descriptor;
    this.renderLoading(descriptor);
    this.position(descriptor.rect);
    // 个人词典词汇发现（Issue #85）与主查询并行：独立请求、独立缓存与降级，
    // 词汇发现失败不影响主查询（错误隔离）。
    this.ensureModel().then(() => {
      if (token !== this.token) return;
      this.runVocabDiscovery(descriptor, token);
    });
    await this.ensureModel();
    if (token !== this.token) return;
    const key = this.cacheKey(descriptor);
    descriptor.key = key;
    const cached = this.cache.get(key);
    if (cached) {
      // 完整匹配复用：不发起请求（由请求计数验证）。
      this.renderResult(descriptor, cached);
      return;
    }
    await this.issue(descriptor, token);
  }

  async issue(descriptor, token) {
    try {
      const payload =
        descriptor.kind === 'lookup'
          ? await requestWordLookup(this.docId, this.page, {
              word: descriptor.word,
              context: descriptor.context,
              parseId: this.parseId,
            })
          : await requestSelectionPreview(this.docId, this.page, {
              parseId: this.parseId,
              text: descriptor.text,
              targetLanguage: DEFAULT_TARGET_LANGUAGE,
            });
      // 迟到响应隔离：令牌已作废（新查询/关闭/翻页/切文档/解析替换）则丢弃。
      if (token !== this.token || !this.open) return;
      this.cache.set(descriptor.key, payload);
      this.renderResult(descriptor, payload);
    } catch (err) {
      if (token !== this.token || !this.open) return;
      // 失败不作成功缓存：仅呈现失败与重试入口。
      this.renderError(descriptor, err);
    }
  }

  /** 失败重试：同一浮层内重新发起当前查询（属于未成功请求的恢复）。 */
  retry() {
    if (!this.open || !this.current) return;
    const descriptor = this.current;
    this.token += 1;
    const token = this.token;
    this.renderLoading(descriptor);
    this.issue(descriptor, token);
  }

  async ensureModel() {
    if (this.modelName) return;
    try {
      const service = await fetchTranslateService();
      this.modelName = service?.model ?? 'unknown';
    } catch {
      this.modelName = 'unknown';
    }
  }

  /**
   * 缓存键：查询类型 + 原文 + 句子上下文 + 解析身份 + 目标语言 + 引擎模型——
   * 正确区分查询类型、原文、上下文、解析及影响结果的配置。
   */
  cacheKey(descriptor) {
    return [
      'v1',
      descriptor.kind,
      descriptor.kind === 'lookup' ? descriptor.word : '',
      descriptor.kind === 'lookup' ? descriptor.context : '',
      descriptor.kind === 'translate' ? descriptor.text : '',
      this.parseId ?? '',
      DEFAULT_TARGET_LANGUAGE,
      this.modelName ?? 'unknown',
    ].join('\u0000');
  }

  /* ---------------- 浮层定位 ---------------- */

  /** 靠近释放位置（默认下方，放不下移上方），水平/垂直钳制在可视区域内。 */
  position(rect) {
    if (!rect) return;
    const body = this.popover.querySelector('#qp-body');
    if (body) body.style.maxHeight = '';
    const width = this.popover.offsetWidth;
    let height = this.popover.offsetHeight;
    const below = window.innerHeight - POPOVER_MARGIN_PX - rect.bottom - 6;
    if (body && height > below && below >= 160) {
      const chrome = height - body.offsetHeight;
      body.style.maxHeight = `${Math.max(80, below - chrome)}px`;
      height = this.popover.offsetHeight;
    }
    const centerX = (rect.left + rect.right) / 2;
    let left = centerX - width / 2;
    left = Math.min(Math.max(left, POPOVER_MARGIN_PX), window.innerWidth - width - POPOVER_MARGIN_PX);
    let top = rect.bottom + 6;
    if (top + height > window.innerHeight - POPOVER_MARGIN_PX) {
      top = rect.top - height - 6;
    }
    if (top < POPOVER_MARGIN_PX) {
      top = Math.max(POPOVER_MARGIN_PX, window.innerHeight - height - POPOVER_MARGIN_PX);
    }
    this.popover.style.left = `${Math.round(left)}px`;
    this.popover.style.top = `${Math.round(top)}px`;
  }

  /* ---------------- 渲染 ---------------- */

  setKind(descriptor, sourceTag) {
    this.el.kind.textContent = descriptor.kind === 'lookup' ? '查词' : '译文';
    if (sourceTag) {
      this.el.source.textContent = sourceTag;
      this.el.source.hidden = false;
    } else {
      this.el.source.hidden = true;
    }
  }

  setNote(text) {
    this.el.note.textContent = text ?? '';
    this.el.note.hidden = !text;
  }

  setStatus(text, { error = false } = {}) {
    this.el.status.textContent = text ?? '';
    this.el.status.hidden = !text;
    this.el.status.classList.toggle('is-error', error);
    this.el.retry.hidden = !error;
  }

  renderLoading(descriptor) {
    this.popover.hidden = false;
    this.setKind(descriptor, null);
    this.setNote('');
    this.setStatus(descriptor.kind === 'lookup' ? '查询中…' : '翻译中…');
    this.el.result.replaceChildren();
    this.el.result.hidden = true;
    this.el.footer.replaceChildren();
    this.el.footer.hidden = true;
    this.renderSaveAction(null);
    this.renderVocabLoading(descriptor);
    this.position(descriptor.rect);
  }

  renderResult(descriptor, payload) {
    this.popover.hidden = false;
    try {
      if (descriptor.kind === 'lookup') {
        if (payload.source === 'dictionary') {
          this.setKind(descriptor, '词典');
          this.setNote('');
          this.setStatus('');
          this.renderDictEntry(payload.entry ?? {}, {
            license: payload.license,
            dataSources: payload.dataSources,
          });
        } else {
          // LLM 解释：标注来源；词典未收录/故障均给出说明（词典故障明确报告）。
          this.setKind(descriptor, 'AI');
          this.setNote(
            payload.dictionaryError
              ? `词典查询失败：${payload.dictionaryError}`
              : `词典未收录「${descriptor.word}」`,
          );
          this.setStatus('');
          this.renderExplanation(payload.explanation ?? '', payload.model ?? '');
        }
        return;
      }
      // 选文翻译预览：原文预览 + 译文 + 引擎与目标语言（临时查询，不插入结果块）。
      this.setKind(descriptor, '选文');
      this.setNote('');
      this.setStatus('');
      this.renderTranslation(descriptor.text, payload.text ?? '', payload.model ?? '');
    } finally {
      // 结果态按实际高度重新钳制视口：加载态高度 ≠ 结果态高度，仅定位一次会让
      // 长结果溢出可视区域（Issue #55 R1 Standards B3 / Spec B2）。保存入口随结果
      // 态呈现（仅成功查词结果；Issue #56）。
      this.renderSaveAction(descriptor);
      this.position(descriptor.rect);
    }
  }

  renderError(descriptor, err) {
    let message;
    if (err?.status === 503) {
      message = '翻译服务未配置：请在服务端设置 MINIMAX_API_KEY 后重启服务。';
      // 词典故障与未配置同时发生：保留词典故障提示（用户看得到为何没有词条）。
      this.setNote(err?.data?.dictionaryError ? `词典查询失败：${err.data.dictionaryError}` : '');
    } else if (err?.status === 409) {
      message = '解析已更新，本次查询已失效：请重新选择后重试。';
      this.setNote('');
    } else {
      message = `${descriptor.kind === 'lookup' ? '查词失败' : '翻译失败'}：${err?.message ?? '未知错误'}`;
      this.setNote('');
    }
    this.setStatus(message, { error: true });
    this.renderSaveAction(null);
    this.position(descriptor.rect);
  }

  /* ---------------- 保存产物（Issue #56） ---------------- */

  /**
   * 保存动作（Issue #56，Issue #57 复用于选文译文）：成功的查词结果提供「保存释义」、
   * 成功的选文译文预览提供「保存译文」入口（浮层头部，不增加结果区高度）。失败态与
   * 加载态不提供——未保存的预览不成为持久结果。
   */
  renderSaveAction(descriptor) {
    const payload = descriptor ? this.cache.get(descriptor.key) : null;
    const resultText = this.composeSaveText(descriptor, payload);
    if (!descriptor || !resultText || !descriptor.anchorUnitId) {
      this.el.save.hidden = true;
      this.el.save.disabled = false;
      this.el.save.textContent = '保存释义';
      this.setSaveStatus('');
      return;
    }
    this.el.save.hidden = false;
    this.el.save.disabled = false;
    this.el.save.textContent = descriptor.kind === 'translate' ? '保存译文' : '保存释义';
    this.setSaveStatus('');
  }

  /**
   * 保存入口的结果内容（参与产物身份）：查词取释义组合文本，选文译文取翻译文本；
   * 无法取得结果文本时返回空串（不提供保存入口）。
   */
  composeSaveText(descriptor, payload) {
    if (!descriptor || !payload) return '';
    if (descriptor.kind === 'lookup') return composeNoteResultText(payload);
    if (descriptor.kind === 'translate') {
      return typeof payload.text === 'string' ? payload.text.trim() : '';
    }
    return '';
  }

  setSaveStatus(text, { error = false } = {}) {
    this.el.saveStatus.textContent = text ?? '';
    this.el.saveStatus.hidden = !text;
    this.el.saveStatus.classList.toggle('is-error', error);
  }

  /**
   * 显式保存当前查询结果（Issue #56 单词释义；Issue #57 选文译文）：产物身份由服务端
   * 按原文与结果内容计算。保存成功后经面板根事件通知产物层就地挂载；重复保存定位
   * 已有块、保持原插入位置；失败就地提示且按钮恢复可重试（保存失败可重试）。
   */
  async saveCurrent() {
    const descriptor = this.current;
    if (!descriptor || !this.open) return;
    if (!this.docId || this.page == null || !this.parseId) return;
    const payload = this.cache.get(descriptor.key);
    const resultText = this.composeSaveText(descriptor, payload);
    if (!resultText || !descriptor.anchorUnitId) return;
    // 保存载荷按查询种类组装：查词（原文=单词、kind 按来源）；选文译文（原文=选文、
    // kind='translation'，目标语言为展示注记）。身份均由服务端按原文+结果计算。
    const isTranslate = descriptor.kind === 'translate';
    const body = {
      parseId: this.parseId,
      sourceText: isTranslate ? descriptor.text : descriptor.word,
      resultText,
      kind: isTranslate ? 'translation' : payload.source === 'dictionary' ? 'dictionary' : 'llm',
      model: isTranslate
        ? (payload.model ?? null)
        : payload.source === 'llm'
          ? (payload.model ?? null)
          : null,
      targetLanguage: isTranslate ? (payload.targetLanguage ?? DEFAULT_TARGET_LANGUAGE) : null,
      anchorUnitId: descriptor.anchorUnitId,
      sourceRanges: descriptor.ranges.map((range) => ({
        unitId: range.unitId,
        textStart: range.textStart,
        textEnd: range.textEnd,
      })),
    };
    this.el.save.disabled = true;
    this.setSaveStatus('保存中…');
    try {
      const response = await requestSaveWordNote(this.docId, this.page, body);
      const note = response?.note;
      if (note?.id) {
        if (response.duplicated === true) this.suppressScrollUntil = performance.now() + 300;
        // 产物层据事件就地挂载/定位（跨面板零耦合：DOM CustomEvent）。
        this.panel.dispatchEvent(
          new CustomEvent(WORD_NOTE_SAVED_EVENT, {
            bubbles: true,
            detail: { note, duplicated: response.duplicated === true },
          }),
        );
      }
      if (response?.duplicated === true) {
        this.setSaveStatus('已保存过：已定位原有结果块');
      } else {
        this.setSaveStatus(
          isTranslate ? '已保存：译文块位于最后一个被选单元下方' : '已保存：结果块位于来源原文下方',
        );
      }
    } catch (err) {
      // 保存失败可重试：按钮恢复可用，错误就地展示。
      this.el.save.disabled = false;
      this.setSaveStatus(`保存失败：${err?.message ?? '未知错误'}`, { error: true });
    }
  }

  /** 词典词条渲染（沿用查词卡片的信息结构：词条/音标/中英释义/元信息/归因）。 */
  renderDictEntry(entry, attribution) {
    const fragment = document.createDocumentFragment();
    const head = document.createElement('p');
    head.className = 'qp-word-row';
    const word = document.createElement('span');
    word.className = 'dict-word';
    word.textContent = entry.word ?? '';
    head.append(word);
    if (entry.phonetic) {
      const phonetic = document.createElement('span');
      phonetic.className = 'dict-phonetic mono';
      phonetic.textContent = entry.phonetic;
      head.append(phonetic);
    }
    fragment.append(head);

    const translationEl = document.createElement('p');
    translationEl.className = 'dict-text qp-block-text';
    const translationLines = renderLines(translationEl, entry.translation);
    if (translationLines > 0) {
      const section = document.createElement('div');
      section.className = 'qp-section';
      const label = document.createElement('span');
      label.className = 'dict-label';
      label.textContent = '释义';
      section.append(label, translationEl);
      fragment.append(section);
    }

    const definitionEl = document.createElement('p');
    definitionEl.className = 'dict-text qp-block-text';
    const definitionLines = renderLines(definitionEl, entry.definition);
    if (definitionLines > 0) {
      const section = document.createElement('div');
      section.className = 'qp-section';
      const label = document.createElement('span');
      label.className = 'dict-label';
      label.textContent = '英释';
      section.append(label, definitionEl);
      fragment.append(section);
    }

    const meta = document.createDocumentFragment();
    const tags = document.createElement('span');
    tags.className = 'dict-tags';
    for (const raw of String(entry.tag ?? '')
      .split(/\s+/)
      .filter(Boolean)) {
      const chip = document.createElement('span');
      chip.className = 'dict-tag';
      chip.textContent = TAG_LABELS[raw] ?? raw;
      tags.append(chip);
    }
    if (tags.childElementCount > 0) meta.append(tags);
    const facts = [];
    if (entry.collins > 0) facts.push(`柯林斯 ${'★'.repeat(entry.collins)}`);
    if (entry.oxford > 0) facts.push('牛津核心');
    const posText = formatPos(entry.pos);
    if (posText) facts.push(posText);
    if (entry.bnc > 0) facts.push(`BNC ${entry.bnc}`);
    if (entry.frq > 0) facts.push(`词频 ${entry.frq}`);
    if (facts.length) {
      const line = document.createElement('span');
      line.className = 'dict-facts';
      line.textContent = facts.join(' · ');
      meta.append(line);
    }
    const exchanges = formatExchange(entry.exchange);
    if (exchanges.length) {
      const line = document.createElement('span');
      line.className = 'dict-exchange';
      line.textContent = exchanges.join(' · ');
      meta.append(line);
    }
    if (meta.childElementCount > 0) {
      const metaEl = document.createElement('div');
      metaEl.className = 'dict-meta';
      metaEl.append(meta);
      fragment.append(metaEl);
    }

    this.el.result.replaceChildren(fragment);
    this.el.result.hidden = false;
    this.renderAttribution(attribution);
  }

  /** LLM 解释渲染：解释文本 + 引擎标注（来源标签已由 setKind 设置为 AI）。 */
  renderExplanation(explanation, model) {
    const textEl = document.createElement('p');
    textEl.className = 'qp-explanation';
    textEl.textContent = String(explanation);
    const engineRow = document.createElement('p');
    engineRow.className = 'qp-engine-row';
    const engine = document.createElement('span');
    engine.className = 'translation-engine mono';
    engine.textContent = model;
    engineRow.append(engine);
    this.el.result.replaceChildren(textEl, engineRow);
    this.el.result.hidden = false;
    this.renderAttribution(null);
  }

  /** 选文翻译渲染：原文预览（完整文本 title 悬浮）+ 译文 + 引擎与目标语言。 */
  renderTranslation(sourceText, text, model) {
    const preview = document.createElement('p');
    preview.className = 'qp-source-preview';
    preview.textContent = `原文：${truncatePreview(sourceText)}`;
    preview.title = String(sourceText ?? '');
    const textEl = document.createElement('p');
    textEl.className = 'translation-text qp-block-text';
    textEl.textContent = String(text);
    const engineRow = document.createElement('p');
    engineRow.className = 'qp-engine-row';
    const engine = document.createElement('span');
    engine.className = 'translation-engine mono';
    engine.textContent = model;
    const target = document.createElement('span');
    target.className = 'translation-target';
    target.textContent = `→ ${LANGUAGE_LABELS[DEFAULT_TARGET_LANGUAGE] ?? DEFAULT_TARGET_LANGUAGE}`;
    engineRow.append(engine, target);
    this.el.result.replaceChildren(preview, textEl, engineRow);
    this.el.result.hidden = false;
    this.renderAttribution(null);
  }

  /** 浮层页脚归因：词典命中展示真实许可与来源；其余场景降级为静态文案。 */
  renderAttribution(attribution) {
    const footer = this.el.footer;
    const license = attribution?.license ?? null;
    const dataSources = attribution?.dataSources ?? null;
    if (!license && !dataSources) {
      footer.textContent = STATIC_ATTRIBUTION_TEXT;
      footer.hidden = true; // LLM 解释/译文无需词典归因：隐藏页脚
      return;
    }
    footer.replaceChildren();
    const main = document.createElement('span');
    main.className = 'dict-attribution-main';
    const licenseName = license?.name ? `${license.name} License` : null;
    main.textContent = `释义来自 ECDICT 离线词典${licenseName ? `（${licenseName}）` : ''}· 离线查询`;
    const details = [license?.copyright, license?.url].filter(Boolean).join(' · ');
    if (details) main.title = details;
    footer.append(main);
    if (dataSources) {
      const sources = document.createElement('span');
      sources.className = 'dict-attribution-sources';
      sources.textContent = `数据来源：${dataSources}`;
      sources.title = dataSources;
      footer.append(sources);
    }
    footer.hidden = false;
  }

  /* ---------------- 个人词典：词汇发现与收录（Issue #85） ---------------- */

  /** 词汇发现缓存键：模式 + 种子 + 语境 + 解析身份 + 引擎模型。 */
  vocabCacheKey(descriptor) {
    return [
      'vd1',
      descriptor.kind === 'lookup' ? 'lookup' : 'selection',
      descriptor.kind === 'lookup' ? descriptor.word : descriptor.text,
      descriptor.kind === 'lookup' ? descriptor.context : descriptor.text,
      this.parseId ?? '',
      this.modelName ?? 'unknown',
    ].join('\u0000');
  }

  /** 词汇发现的种子与语境：查词 = 词 + 所在句子；拖选 = 选文 + 选文。 */
  vocabSeedOf(descriptor) {
    if (descriptor.kind === 'lookup') {
      return { seed: descriptor.word, context: descriptor.context };
    }
    return { seed: descriptor.text, context: descriptor.text };
  }

  /** 词汇区加载态（清空旧内容；上下文缺失时隐藏词汇区）。 */
  renderVocabLoading(descriptor) {
    const vocab = this.el.vocab;
    if (!vocab) return;
    const { context } = this.vocabSeedOf(descriptor);
    if (!context || !context.trim()) {
      vocab.hidden = true;
      vocab.replaceChildren();
      return;
    }
    vocab.hidden = false;
    vocab.replaceChildren();
    const head = document.createElement('div');
    head.className = 'qp-vocab-head';
    const title = document.createElement('span');
    title.className = 'qp-vocab-title';
    title.textContent = '个人词典';
    head.append(title);
    const loading = document.createElement('p');
    loading.className = 'vocab-loading';
    loading.textContent = '词典发现中…';
    vocab.append(head, loading);
  }

  /**
   * 发起词汇发现（与主查询并行、独立降级）：成功缓存并渲染；失败仅在词汇区
   * 展示错误与保留候选入口（保留候选不需要 LLM）。迟到响应以令牌隔离。
   */
  async runVocabDiscovery(descriptor, token) {
    const vocab = this.el.vocab;
    if (!vocab || !this.open || token !== this.token) return;
    const { seed, context } = this.vocabSeedOf(descriptor);
    if (!seed?.trim() || !context?.trim()) return;
    const key = this.vocabCacheKey(descriptor);
    const cached = this.vocabCache.get(key);
    if (cached) {
      this.renderVocab(descriptor, cached);
      return;
    }
    let payload;
    try {
      payload = await requestVocabularyDiscover({
        mode: descriptor.kind === 'lookup' ? 'lookup' : 'selection',
        seed,
        context,
        documentId: this.docId,
        page: this.page,
        parseId: this.parseId,
      });
    } catch (err) {
      if (token !== this.token || !this.open) return;
      this.renderVocabError(descriptor, err);
      return;
    }
    if (token !== this.token || !this.open) return;
    this.vocabCache.set(key, payload);
    this.renderVocab(descriptor, payload);
  }

  /** 词汇区错误态：清晰反馈（未配置/故障/解析失效），不伪造词典依据。 */
  renderVocabError(descriptor, err) {
    const vocab = this.el.vocab;
    if (!vocab) return;
    this.renderVocabLoading(descriptor);
    vocab.querySelector('.vocab-loading')?.remove();
    const error = document.createElement('p');
    error.className = 'vocab-error-text';
    if (err?.status === 503) {
      error.textContent = VOCABULARY_UNCONFIGURED;
    } else if (err?.status === 409) {
      error.textContent = '解析已更新，词汇发现已失效：请重新选择后重试。';
    } else {
      error.textContent = `词汇发现失败：${err?.message ?? '未知错误'}`;
    }
    const status = document.createElement('span');
    status.className = 'vocab-keep-status';
    status.hidden = true;
    vocab.append(error, this.buildKeepButton(descriptor, { container: vocab }), status);
    this.position(descriptor.rect);
  }

  /** 保留待匹配候选按钮（保留候选不需要 LLM；成功后禁用）。expression 为要保留的表达（默认用户的点击词/选文）。 */
  buildKeepButton(descriptor, { container = null, expression = null, form = null, item = null } = {}) {
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.className = 'vocab-keep';
    keep.textContent = '保留待匹配候选';
    let operationId = null;
    keep.addEventListener('click', async () => {
      operationId ??= crypto.randomUUID();
      keep.disabled = true;
      const { seed, context } = this.vocabSeedOf(descriptor);
      try {
        if (item?.shownPromise) await item.shownPromise;
        await requestKeepCandidate({
          operationId,
          recommendationId: item?.recommendationId,
          expression: expression ?? seed,
          sentence: context,
          form: form && context.includes(form) ? form : seed,
          reading: {
            documentId: this.docId,
            page: this.page,
            parseId: this.parseId,
            anchorUnitId: descriptor.anchorUnitId,
            sourceRanges: descriptor.ranges.map((range) => ({
              unitId: range.unitId,
              textStart: range.textStart,
              textEnd: range.textEnd,
            })),
          },
        });
        const status = container?.querySelector('.vocab-keep-status') ?? null;
        if (status) {
          status.textContent = '已保留待匹配候选';
          status.hidden = false;
        }
        keep.textContent = '已保留 ✓';
        keep.disabled = true;
      } catch (keepErr) {
        keep.disabled = false;
        const status = container?.querySelector('.vocab-keep-status') ?? null;
        if (status) {
          status.textContent = `保留失败：${keepErr?.message ?? '未知错误'}`;
          status.hidden = false;
          status.classList.add('is-error');
        }
      }
    });
    return keep;
  }

  /**
   * 渲染词汇发现结果（Issue #85）：模拟来源标注（mock 属性明确展示）；每个发现
   * 的表达独立呈现状态——匹配（推荐义项 + 可改选其他义项 + 收录）、词典未命中
   * （不伪造词典依据 + 可保留候选）、无法匹配（义项完整提供 + 可保留候选）。
   * 已收录义项反馈收录状态；再次收录 = 保存本次语境（追加阅读记录）。
   */
  renderVocab(descriptor, payload) {
    const vocab = this.el.vocab;
    if (!vocab) return;
    vocab.hidden = false;
    vocab.replaceChildren();
    const head = document.createElement('div');
    head.className = 'qp-vocab-head';
    const title = document.createElement('span');
    title.className = 'qp-vocab-title';
    title.textContent = '个人词典';
    const sourceTag = document.createElement('span');
    sourceTag.className = 'vocab-source-tag';
    sourceTag.textContent = `模拟词典 · ${payload.source?.displayName ?? '模拟来源'}`;
    if (payload.source?.notice) sourceTag.title = payload.source.notice;
    head.append(title, sourceTag);
    vocab.append(head);

    const items = Array.isArray(payload.items) ? payload.items : [];
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'vocab-missing-text';
      empty.textContent = '未能识别可收录的表达。';
      vocab.append(empty, this.buildKeepButton(descriptor, { container: vocab }));
      const status = document.createElement('span');
      status.className = 'vocab-keep-status';
      status.hidden = true;
      vocab.append(status);
      this.position(descriptor.rect);
      return;
    }
    for (const item of items) {
      item.recommendationId = crypto.randomUUID();
      vocab.append(this.buildVocabItem(descriptor, payload, item));
    }
    const shownPromise = recordVocabularyShown(
      items.map((item) => ({
        id: item.recommendationId,
        expression: item.expression,
        assetId: item.collectedAssetId,
      })),
    ).catch(() => {});
    for (const item of items) item.shownPromise = shownPromise;
    this.position(descriptor.rect);
  }

  buildVocabItem(descriptor, payload, item) {
    const el = document.createElement('div');
    el.className = 'vocab-item';
    el.dataset.status = item.status;
    el.dataset.expression = item.expression ?? '';

    const head = document.createElement('div');
    head.className = 'vocab-item-head';
    const expression = document.createElement('span');
    expression.className = 'vocab-expression';
    expression.textContent = item.expression ?? '';
    head.append(expression);
    if (item.entry?.type) {
      const typeTag = document.createElement('span');
      typeTag.className = 'vocab-expression-type';
      typeTag.textContent = EXPRESSION_TYPE_LABELS[item.entry.type] ?? item.entry.type;
      head.append(typeTag);
    }
    if (item.status === 'not-in-dictionary') {
      const missing = document.createElement('div');
      missing.className = 'vocab-missing';
      const text = document.createElement('p');
      text.className = 'vocab-missing-text';
      text.textContent = `模拟词典未收录「${item.expression ?? descriptor.word ?? ''}」。`;
      missing.append(
        text,
        this.buildKeepButton(descriptor, {
          container: missing,
          expression: item.expression,
          form: item.form,
        }),
      );
      const keepStatus = document.createElement('span');
      keepStatus.className = 'vocab-keep-status';
      keepStatus.hidden = true;
      missing.append(keepStatus);
      el.append(head, missing);
      return el;
    }
    if (item.status === 'no-sense-match') {
      const nomatch = document.createElement('div');
      nomatch.className = 'vocab-nomatch';
      const text = document.createElement('p');
      text.className = 'vocab-nomatch-text';
      text.textContent = '无法确定语境义项：请从下列义项中改选，或保留待匹配候选。';
      nomatch.append(text);
      el.append(head, nomatch);
      // 无法匹配：全部义项直接展开供改选。
      this.appendSenseRows(el, descriptor, payload, item, { collapsed: false });
      el.append(
        this.buildKeepButton(descriptor, {
          container: el,
          expression: item.expression,
          form: item.form,
          item,
        }),
      );
      const keepStatus = document.createElement('span');
      keepStatus.className = 'vocab-keep-status';
      keepStatus.hidden = true;
      el.append(keepStatus);
      return el;
    }
    // matched：默认展示推荐义项（简短原释义 + 来源 + 收录状态），其他义项可展开改选。
    el.append(head);
    this.appendSenseRows(el, descriptor, payload, item, { collapsed: true });
    return el;
  }

  /**
   * 义项行列表：collapsed 时仅推荐义项可见，其余义项收在「其他义项」内（展开后
   * 改选收录）；每个义项行只渲染词典提供的原释义/翻译/例句（用户不能将改写的
   * 文字冒充来源词典原释义）。
   */
  appendSenseRows(el, descriptor, payload, item, { collapsed }) {
    const senses = item.entry?.senses ?? [];
    const recommendedId = item.recommendedSenseId;
    const other = [];
    for (const sense of senses) {
      const isRecommended = sense.senseId === recommendedId;
      const row = this.buildSenseRow(descriptor, payload, item, sense, isRecommended);
      if (!collapsed || isRecommended) el.append(row);
      else other.push(row);
    }
    if (other.length === 0) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'vocab-more';
    more.textContent = `其他义项（${other.length}）`;
    const list = document.createElement('div');
    list.className = 'vocab-sense-list';
    list.hidden = true;
    for (const row of other) list.append(row);
    more.addEventListener('click', () => {
      list.hidden = !list.hidden;
      more.textContent = list.hidden ? `其他义项（${other.length}）` : '收起其他义项';
      this.position(descriptor.rect);
    });
    el.append(more, list);
  }

  buildSenseRow(descriptor, payload, item, sense, isRecommended) {
    const row = document.createElement('div');
    row.className = 'vocab-sense';
    row.dataset.senseId = sense.senseId;
    const definition = document.createElement('p');
    definition.className = 'vocab-sense-definition';
    definition.textContent = sense.definition ?? '';
    row.append(definition);
    const gloss = (sense.translations ?? []).find((t) => typeof t?.text === 'string' && t.text);
    if (gloss) {
      const glossEl = document.createElement('p');
      glossEl.className = 'vocab-sense-gloss';
      glossEl.textContent = gloss.text;
      row.append(glossEl);
    }
    const example = (sense.examples ?? []).find((e) => typeof e?.text === 'string' && e.text);
    if (example) {
      const exampleEl = document.createElement('p');
      exampleEl.className = 'vocab-sense-example';
      exampleEl.textContent = example.text;
      row.append(exampleEl);
    }
    const actionRow = document.createElement('div');
    actionRow.className = 'vocab-sense-actions';
    if (isRecommended) {
      const chip = document.createElement('span');
      chip.className = 'vocab-recommended-chip';
      chip.textContent = '推荐';
      actionRow.append(chip);
    }
    const collect = document.createElement('button');
    collect.type = 'button';
    collect.className = 'vocab-collect';
    collect.dataset.senseId = sense.senseId;
    collect.textContent = item.collectedAssetIds?.[sense.senseId] ? '保存本次语境' : '收录';
    const collectStatus = document.createElement('span');
    collectStatus.className = 'vocab-collect-status';
    collectStatus.hidden = true;
    collect.addEventListener('click', () => {
      this.collectSense(descriptor, payload, item, sense, collect, collectStatus);
    });
    actionRow.append(collect, collectStatus);
    row.append(actionRow);
    return row;
  }

  /**
   * 收录一个义项（确认推荐或改选后）：写入学习资产；已收录资产再次收录 = 保存
   * 本次语境（服务端按语境身份去重，重试幂等）。失败就地提示且按钮恢复可重试。
   */
  async collectSense(descriptor, payload, item, sense, collect, collectStatus) {
    if (collect.disabled) return;
    const { seed, context } = this.vocabSeedOf(descriptor);
    // 句中形式：优先用发现阶段报告的原文形式（能在原句中找到时），否则用用户
    // 的点击词/选文（阅读记录的「句中形式」如实反映原文）。
    const inText =
      typeof item.form === 'string' && item.form && context.includes(item.form) ? item.form : seed;
    const formStart = inText && context.includes(inText) ? context.indexOf(inText) : null;
    const viaRecommended = item.recommendedSenseId === sense.senseId;
    collect.dataset.operationId ||= crypto.randomUUID();
    collect.disabled = true;
    collectStatus.hidden = true;
    collectStatus.classList.remove('is-error');
    try {
      if (item.shownPromise) await item.shownPromise;
      const response = await requestVocabularyCollect({
        operationId: collect.dataset.operationId,
        recommendationId: item.recommendationId,
        senseRef: { sourceId: payload.source?.id, entryId: item.entry?.entryId, senseId: sense.senseId },
        sentence: context,
        form: inText || null,
        formStart: formStart ?? undefined,
        formEnd: formStart != null ? formStart + (inText?.length ?? 0) : undefined,
        reading: {
          documentId: this.docId,
          page: this.page,
          parseId: this.parseId,
          anchorUnitId: descriptor.anchorUnitId,
          sourceRanges: descriptor.ranges.map((range) => ({
            unitId: range.unitId,
            textStart: range.textStart,
            textEnd: range.textEnd,
          })),
        },
        viaRecommended,
      });
      // 更新缓存中的发现载荷：该项义项已收录（界面与缓存一致）。
      delete collect.dataset.operationId;
      item.collectedAssetIds ??= {};
      item.collectedAssetIds[sense.senseId] = response.asset?.id ?? null;
      if (viaRecommended) item.collectedAssetId = response.asset?.id ?? item.collectedAssetId;
      const wasCollected = collect.textContent === '保存本次语境';
      collect.textContent = '保存本次语境';
      collect.disabled = false;
      collectStatus.textContent = response.readingDuplicated
        ? '本次语境已保存过'
        : wasCollected
          ? '本次语境已保存'
          : '已收录到个人词典';
      collectStatus.hidden = false;
    } catch (err) {
      collect.disabled = false;
      collectStatus.textContent = `收录失败：${err?.message ?? '未知错误'}`;
      collectStatus.hidden = false;
      collectStatus.classList.add('is-error');
    }
  }
}
