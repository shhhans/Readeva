import {
  fetchParseService,
  fetchParseStatus,
  fetchParseResult,
  fetchParseProgress,
  requestPageParse,
  requestPageReparse,
  reparseAllPages,
  retryFailedPages,
  updateReadingPosition,
} from './api.js';
import { escapeSelector } from './dom-utils.js';

const POLL_INTERVAL_MS = 500;
const POLL_MAX_MS = 10 * 60 * 1000;
/** 自愈重报阅读位置的冷却时间（避免无队列可建时重复请求）。 */
const SELF_HEAL_COOLDOWN_MS = 10_000;
/**
 * 整体进度慢刷新间隔（毫秒）：阅读视图打开期间的兜底快照刷新。
 * 取 8s（落在 5–10s 区间）：既能让头部文本跟上后台补全，又不会退化成秒级轮询。
 */
const SUMMARY_SLOW_REFRESH_MS = 8_000;

/** 批量操作 kind → 状态行标签（Issue #36）。 */
const BATCH_KIND_LABELS = {
  'reparse-all': '全部重新解析',
  'retry-failed': '重试失败页',
};
/** 批量无操作短提示的展示时长（毫秒）。 */
const BATCH_NOTICE_MS = 4000;

/** 内容块列表变化事件：联动层据此重建原页覆盖框（Issue #4）。 */
export const BLOCKS_CHANGED_EVENT = 'parse-blocks-changed';

/**
 * 内容层展开请求事件：联动定位折叠层内节点时由联动层在面板根上派发（跨面板
 * 零耦合），面板自行展开对应层（幂等：已展开时无操作）。
 */
export const LAYER_EXPAND_EVENT = 'parse-layer-expand';

/** 单页状态 → 内容列表内联状态条目的徽标文案。 */
const STATE_LABELS = {
  idle: '未开始',
  queued: '排队中',
  running: '解析中',
  succeeded: '已完成',
  failed: '解析失败',
};

/**
 * Heron 区域类别 → 简洁类别名（Issue #35：区域节点只显示简洁类别，
 * 置信度等识别信息置于详情，不拼接全文）。
 */
const REGION_CATEGORIES = {
  title: '标题',
  section_header: '小节标题',
  paragraph: '段落',
  text: '段落',
  list_item: '列表项',
  table: '表格',
  document_index: '目录',
  picture: '图片',
  caption: '图注',
  footnote: '脚注',
  code: '代码',
  formula: '公式',
  page_header: '页眉',
  page_footer: '页脚',
  page_number: '页码',
  key_value_region: '键值区域',
  form: '表单',
  checkbox_selected: '勾选框',
  checkbox_unselected: '勾选框',
};

/** 可整块翻译的块类型（与旧版块按钮一致；图片等无文本块不提供）。 */
const TRANSLATABLE_KINDS = new Set(['heading', 'paragraph', 'list', 'table']);

/**
 * 英文式整词 token（Issue #55 整词选择）：词内撇号与连字符保留为单词一部分
 *（如 don't、well-known、state-of-the-art），外围标点/空白不属于单词。
 */
const WORD_TOKEN_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

/**
 * 把文本渲染为「整词 span + 其余原文文本节点」序列（Issue #55 整词选择的渲染基础）：
 * - 词 span（.q-word）携带 data-q-start（该词在完整文本中的字符起点），供跨单元
 *   组合选文时按真实字符范围还原词间原始标点与分隔（不依赖单节点包含猜测）；
 * - 非词文本（标点/空白）保持原文文本节点，字符序列与原文完全一致（textContent 不变）。
 */
function renderWordSpans(el, text) {
  const source = String(text ?? '');
  el.replaceChildren();
  WORD_TOKEN_RE.lastIndex = 0;
  let last = 0;
  for (let match = WORD_TOKEN_RE.exec(source); match; match = WORD_TOKEN_RE.exec(source)) {
    if (match.index > last) el.append(document.createTextNode(source.slice(last, match.index)));
    const word = document.createElement('span');
    word.className = 'q-word';
    word.dataset.qStart = String(match.index);
    word.textContent = match[0];
    el.append(word);
    last = match.index + match[0].length;
  }
  if (last < source.length) el.append(document.createTextNode(source.slice(last)));
}

/** 查询文本容器标记（Issue #55）：词 span 的宿主元素，组合选文时从它读完整原文。 */
function markQueryText(el) {
  el.dataset.qText = '';
  return el;
}

/**
 * 阅读视图右侧面板：展示当前页解析状态与结构化内容。
 *
 * - 原页立即打开，面板独立异步加载，不阻塞阅读；
 * - 单页状态内联在内容列表里（未开始/排队中/解析中/已完成/解析失败）；
 *   失败条目带状态徽标、失败原因与显式重试按钮；
 * - 整体进度只有面板头部一处静态文本：事件（派发/完成/失败/重试/翻页）时取一次
 *   快照更新，阅读视图打开期间另以固定 8s 间隔慢刷新一次（离开阅读视图即停止，
 *   不做秒级轮询、不重建页码芯片）；
 * - 按阅读顺序渲染标题、段落、列表、表格与图片资源；缺少位置的块照常展示；
 * - 服务端已持久化的页直接取回结果，不重新解析。
 */
export class ParsePanel {
  constructor({ root }) {
    this.root = root;
    this.contentEl = root.querySelector('#parse-content');
    this.stateEl = root.querySelector('#parse-state');
    this.blocksEl = root.querySelector('#parse-blocks');
    this.hintEl = root.querySelector('#parse-hint');
    this.summaryEl = root.querySelector('#parse-summary');
    // 批量重新解析（Issue #36）：入口按钮 + 批量进度状态行 + 确认对话框（应用级）。
    this.batchEl = root.querySelector('#parse-batch');
    this.batchRetryButton = root.querySelector('#batch-retry-failed');
    this.batchReparseAllButton = root.querySelector('#batch-reparse-all');
    this.batchStatusEl = root.querySelector('#parse-batch-status');
    this.reparseAllDialog = document.getElementById('reparse-all-dialog');
    this.batchNoticeTimer = 0;
    this.serviceConfigured = null; // null = 尚未探测
    this.docId = null;
    this.page = null;
    this.parseId = null; // 当前页解析身份（译文绑定/取回用，Issue #8）
    this.generation = 0;
    this.pollTimer = 0;
    this.pollDeadline = 0;
    this.summaryTimer = 0;
    this.summarySlowTimer = 0;
    this.stateKey = '';
    this.lastSelfHealAt = 0;
    // 联动层请求展开折叠内容层（如默认折叠的 furniture）：点击原页覆盖框定位时
    // 先展开再滚动，否则 display:none 的节点几何不可用、滚动定位失效。
    this.root.addEventListener(LAYER_EXPAND_EVENT, (event) => {
      const layer = event.detail?.layer;
      if (typeof layer === 'string' && layer) this.expandLayer(layer);
    });
    // 批量入口（Issue #36）：仅解析失败页直接执行；全部重新解析先确认
    //（对话框提示成功替换的页面会清除旧译文，取消零请求）。
    this.batchRetryButton?.addEventListener('click', () => {
      this.startRetryFailedBatch().catch(() => {});
    });
    this.batchReparseAllButton?.addEventListener('click', () => {
      if (!this.docId) return;
      const summary = this.reparseAllDialog?.querySelector('#reparse-all-summary');
      if (summary)
        summary.textContent = `将对当前打开的整份 PDF（第 ${this.page ?? '?'} 页优先）逐页重新解析。`;
      this.reparseAllDialog?.showModal();
    });
    this.reparseAllDialog?.addEventListener('close', () => {
      if (this.reparseAllDialog.returnValue !== 'confirm') return; // 取消：零请求
      this.startReparseAllBatch().catch(() => {});
    });
  }

  /* ---------------- 内联状态（内容列表内） ---------------- */

  /**
   * 渲染当前页的状态条目：徽标 + 说明 +（失败时）显式重试按钮 +（已完成时）
   * 重新解析入口（Issue #9：新结果成功后替换当前解析并清除其绑定译文）。
   * 状态条目位于内容列表顶部，与内容块同属一个滚动区。
   */
  renderState(status, error = '', { reparse = false, reparseFailed = false } = {}) {
    this.stateEl.replaceChildren();
    if (!status) return;
    const entry = document.createElement('div');
    entry.className = `parse-entry parse-entry-${status}`;
    entry.dataset.pageStatus = status;
    if (reparse) entry.dataset.reparse = 'true';
    if (reparseFailed) entry.dataset.reparseFailed = 'true';
    const badge = document.createElement('span');
    badge.className = 'parse-entry-badge';
    badge.textContent = STATE_LABELS[status] ?? status;
    const text = document.createElement('span');
    text.className = 'parse-entry-text';
    text.textContent = this.stateText(status, error, { reparse, reparseFailed });
    entry.append(badge, text);
    if (status === 'failed') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'parse-entry-retry';
      retry.textContent = reparseFailed ? '重试重新解析' : '重试解析';
      retry.title = reparseFailed
        ? '重新解析此页：新结果成功后替换当前解析并清除其绑定译文'
        : '重新发起此页解析';
      retry.addEventListener('click', () => {
        const action = reparseFailed ? this.startReparse() : this.startParse();
        action.catch(() => {});
      });
      entry.append(retry);
    }
    if (status === 'succeeded') {
      const reparseButton = document.createElement('button');
      reparseButton.type = 'button';
      reparseButton.className = 'parse-entry-reparse';
      reparseButton.textContent = '重新解析';
      reparseButton.title = '重新解析此页：新结果成功后替换当前解析并清除其绑定译文；失败保留原成果';
      reparseButton.addEventListener('click', () => {
        this.startReparse().catch(() => {});
      });
      entry.append(reparseButton);
    }
    this.stateEl.append(entry);
  }

  /** 状态条目的说明文案（页码来自当前页；重新解析语义见 Issue #9）。 */
  stateText(status, error, { reparse = false, reparseFailed = false } = {}) {
    const page = this.page ?? '?';
    switch (status) {
      case 'idle':
        return `第 ${page} 页尚未开始解析`;
      case 'queued':
        return reparse ? `第 ${page} 页重新解析排队中…` : `第 ${page} 页排队等待解析…`;
      case 'running':
        return reparse ? `第 ${page} 页正在重新解析…` : `第 ${page} 页正在解析…`;
      case 'succeeded':
        return `第 ${page} 页解析完成`;
      case 'failed':
        return reparseFailed
          ? `第 ${page} 页重新解析失败（已保留原解析与译文）：${error || '原因未知'}`
          : `第 ${page} 页解析失败：${error || '原因未知'}`;
      default:
        return '';
    }
  }

  /** 更新单页状态；状态（及原因/重新解析标记）变化时返回 true（用于触发事件式刷新）。 */
  setState(status, error = '', options = {}) {
    const { reparse = false, reparseFailed = false } = options;
    const key = `${status}|${error}|${reparse ? 're' : ''}|${reparseFailed ? 'rf' : ''}`;
    if (key === this.stateKey) return false;
    this.stateKey = key;
    this.renderState(status, error, { reparse, reparseFailed });
    return true;
  }

  clearContent() {
    this.blocksEl.replaceChildren();
    // 注意：不清 this.parseId——renderBlocks 内部会先调用本方法清空 DOM，
    // 随后以当前解析身份发事件；解析身份的生命周期由 showPage/reset/loadResult 管理。
    this.notifyBlocksChanged();
  }

  /**
   * 内容列表变化事件：联动层据此重建原页覆盖框（Issue #4）；翻译层据此取回
   * 当前页解析绑定的译文（Issue #8）。detail 携带 docId/page/parseId。
   */
  notifyBlocksChanged() {
    this.root.dispatchEvent(
      new CustomEvent(BLOCKS_CHANGED_EVENT, {
        bubbles: true,
        detail: { docId: this.docId, page: this.page, parseId: this.parseId ?? null },
      }),
    );
  }

  /* ---------------- 生命周期 ---------------- */

  reset() {
    this.generation += 1;
    clearTimeout(this.pollTimer);
    this.pollTimer = 0;
    clearTimeout(this.summaryTimer);
    this.summaryTimer = 0;
    // 离开阅读视图：停止慢刷新（头部快照不再取数）。
    this.stopSlowSummary();
    this.hideSummary();
    this.lastSelfHealAt = 0;
    // 批量入口随文档离开隐藏（Issue #36）；进行中的批量继续在服务端推进。
    clearTimeout(this.batchNoticeTimer);
    this.batchNoticeTimer = 0;
    this.hideBatchStatus();
    if (this.batchEl) this.batchEl.hidden = true;
    this.docId = null;
    this.page = null;
    this.parseId = null;
    this.pollDeadline = 0;
    this.stateKey = '';
    this.stateEl.replaceChildren();
    this.clearContent();
    this.hintEl.hidden = true;
  }

  /** 切换到指定文档页；同页重复调用为无操作。 */
  showPage(docId, page) {
    if (this.docId === docId && this.page === page) return;
    this.generation += 1;
    clearTimeout(this.pollTimer);
    this.pollTimer = 0;
    clearTimeout(this.summaryTimer);
    this.summaryTimer = 0;
    this.docId = docId;
    this.page = page;
    this.parseId = null;
    this.stateKey = '';
    this.stateEl.replaceChildren();
    this.clearContent();
    // 尚未探测到服务配置前不渲染任何状态条目：避免「未配置解析服务」时闪现进度残留。
    if (this.serviceConfigured === true) this.setState('idle');
    this.load().catch((err) => {
      console.warn('解析面板加载失败', err);
    });
  }

  async load() {
    const generation = this.generation;
    this.pollDeadline = 0;
    if (this.serviceConfigured === null) {
      const service = await fetchParseService();
      // 页面可能已切换，丢弃过期响应。
      if (generation !== this.generation) return;
      this.serviceConfigured = Boolean(service.configured);
    }
    if (!this.serviceConfigured) {
      // 未配置解析服务：只保留一行静态提示，界面无任何进度残留。
      this.hideSummary();
      this.hideBatchStatus();
      if (this.batchEl) this.batchEl.hidden = true;
      this.hintEl.hidden = false;
      this.stateKey = '';
      this.stateEl.replaceChildren();
      this.clearContent();
      return;
    }
    this.hintEl.hidden = true;
    // 服务已配置：此时才渲染单页状态条目与批量入口（此前界面无任何进度残留）。
    if (this.batchEl) this.batchEl.hidden = false;
    if (!this.stateKey) this.setState('idle');
    // 事件式刷新整体进度（打开/翻页等事件后取一次快照，不轮询）。
    this.refreshSummary();
    // 阅读视图打开期间开启慢刷新（固定 8s 间隔），离开阅读视图即停止。
    this.scheduleSlowSummary();
    await this.refreshStatus(generation, { startIfIdle: true });
  }

  async refreshStatus(generation, { startIfIdle = false } = {}) {
    if (generation !== this.generation) return;
    const { docId, page } = this;
    let status;
    try {
      status = await fetchParseStatus(docId, page);
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState('failed', `获取解析状态失败：${err.message}`);
      this.refreshSummary();
      return;
    }
    if (generation !== this.generation) return;

    if (status.status === 'succeeded') {
      await this.loadResult(generation);
      return;
    }
    if (status.status === 'failed') {
      // 重新解析失败（Issue #9）：原解析与译文保留，失败原因反馈在状态条目，
      // 旧内容继续展示（不切换状态为成功）。
      const reparseFailed = status.reparseFailed === true;
      if (
        this.setState(
          'failed',
          status.error ?? (reparseFailed ? '重新解析失败，原因未知' : '解析失败，原因未知'),
          { reparseFailed },
        )
      ) {
        this.refreshSummary();
      }
      if (reparseFailed && status.parseId) {
        await this.loadResult(generation, { keepState: true });
      }
      return;
    }
    if (status.status === 'running') {
      if (this.setState('running', '', { reparse: status.reparse === true })) this.refreshSummary();
      // 首次加载即见到「已开始」（如另一端已发起）时同样需要超时基线。
      if (!this.pollDeadline) this.pollDeadline = Date.now() + POLL_MAX_MS;
      this.schedulePoll(generation);
      return;
    }
    if (status.status === 'queued') {
      // 已被调度器接受但并发占满：排在队列中等待解析（含重新解析任务，Issue #9）。
      if (this.setState('queued', '', { reparse: status.reparse === true })) this.refreshSummary();
      if (!this.pollDeadline) this.pollDeadline = Date.now() + POLL_MAX_MS;
      this.schedulePoll(generation);
      return;
    }
    // idle：未开始。
    if (startIfIdle) {
      await this.startParse(generation);
    } else {
      this.setState('idle');
    }
  }

  async startParse(generation = this.generation) {
    if (generation !== this.generation) return;
    const { docId, page } = this;
    let body;
    try {
      body = await requestPageParse(docId, page);
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState('failed', `发起解析失败：${err.message}`);
      this.refreshSummary();
      return;
    }
    if (generation !== this.generation) return;
    this.setState(body?.status === 'queued' ? 'queued' : 'running');
    this.pollDeadline = Date.now() + POLL_MAX_MS;
    this.schedulePoll(generation);
    // 派发事件（含显式重试）：刷新一次整体进度。
    this.refreshSummary();
  }

  /**
   * 重新解析当前页（Issue #9）：POST /reparse 后进入轮询。新结果成功后整体替换
   * 该页解析并清除旧绑定译文；失败保留原解析与译文（状态条目反馈 reparseFailed）。
   */
  async startReparse(generation = this.generation) {
    if (generation !== this.generation) return;
    const { docId, page } = this;
    let body;
    try {
      body = await requestPageReparse(docId, page);
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState('failed', `发起重新解析失败：${err.message}`);
      this.refreshSummary();
      return;
    }
    if (generation !== this.generation) return;
    this.setState(body?.status === 'queued' ? 'queued' : 'running', '', { reparse: true });
    this.pollDeadline = Date.now() + POLL_MAX_MS;
    this.schedulePoll(generation);
    // 派发事件（重新解析）：刷新一次整体进度。
    this.refreshSummary();
  }

  schedulePoll(generation) {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollOnce(generation).catch(() => {});
    }, POLL_INTERVAL_MS);
  }

  async pollOnce(generation) {
    if (generation !== this.generation) return;
    if (Date.now() > this.pollDeadline) {
      this.setState('failed', '解析任务长时间未完成，可稍后重试。');
      this.refreshSummary();
      return;
    }
    const { docId, page } = this;
    let status;
    try {
      status = await fetchParseStatus(docId, page);
    } catch {
      // 服务可能正在重启（如测试中）：任务丢失后状态回到 idle，重新发起。
      if (generation !== this.generation) return;
      this.schedulePoll(generation);
      return;
    }
    if (generation !== this.generation) return;
    if (status.status === 'idle') {
      // 服务重启导致进行中任务丢失：重新发起解析。
      await this.startParse(generation);
      return;
    }
    await this.refreshStatus(generation);
  }

  /* ---------------- 整体进度（事件式静态文本） ---------------- */

  /** 隐藏整体进度文本（未配置解析服务 / 无快照时）。 */
  hideSummary() {
    this.summaryEl.textContent = '';
    this.summaryEl.hidden = true;
  }

  /**
   * 事件式刷新整体进度：仅在派发/完成/失败/重试/翻页等事件后取一次快照。
   * 没有秒级轮询，也不重建任何页码列表（面板头部只有一处静态文本）。
   */
  refreshSummary() {
    if (!this.docId || this.serviceConfigured !== true) return;
    // 事件刚取过快照 → 慢刷新重新计时，避免事件后紧接着重复取数。
    this.scheduleSlowSummary();
    if (this.summaryTimer) return; // 同一批事件合并为一次刷新
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = 0;
      this.fetchSummary().catch(() => {});
    }, 0);
  }

  /** 取一次整本进度快照：更新头部静态文本，并做低成本自愈检查。 */
  async fetchSummary() {
    const generation = this.generation;
    let snapshot;
    try {
      snapshot = await fetchParseProgress(this.docId);
    } catch {
      /* 服务不可达/重启中：保持当前文本 */
      return;
    }
    if (generation !== this.generation) return;
    this.applySummary(snapshot);
    // 低成本自愈：队列与进行中任务都丢失（如服务重启）且仍有未开始页时，
    // 自动重新上报阅读位置恢复调度（带冷却；Issue #6 的完整重连调度另行交付）。
    if (snapshot.idle > 0 && snapshot.running === 0 && snapshot.queued === 0) {
      const now = Date.now();
      if (now - this.lastSelfHealAt > SELF_HEAL_COOLDOWN_MS) {
        this.lastSelfHealAt = now;
        updateReadingPosition(this.docId, this.page).catch(() => {});
      }
    }
  }

  /* ---------------- 整体进度慢刷新（阅读期间定时快照） ---------------- */

  /**
   * 安排下一次慢刷新（幂等）：仅在阅读视图打开且解析服务已配置时运行。
   * 每次快照（事件式或慢刷新）后都重新计时 → 相邻两次快照间隔 ≥ 8s，
   * 既不会退化成秒级轮询，也不会在事件后紧接着重复取数。
   */
  scheduleSlowSummary() {
    clearTimeout(this.summarySlowTimer);
    this.summarySlowTimer = 0;
    if (this.serviceConfigured !== true || !this.docId) return;
    this.summarySlowTimer = setTimeout(() => {
      this.summarySlowTimer = 0;
      this.slowRefreshSummary().catch(() => {});
    }, SUMMARY_SLOW_REFRESH_MS);
  }

  /** 停止慢刷新（离开阅读视图 / 面板重置）。 */
  stopSlowSummary() {
    clearTimeout(this.summarySlowTimer);
    this.summarySlowTimer = 0;
  }

  /**
   * 慢刷新一次整本快照：只更新头部静态文本。
   * 不做自愈重排（自愈仍由事件式刷新驱动，调度语义不变）。
   */
  async slowRefreshSummary() {
    const generation = this.generation;
    if (generation !== this.generation) return;
    if (this.serviceConfigured !== true || !this.docId) return;
    try {
      const snapshot = await fetchParseProgress(this.docId);
      if (generation !== this.generation) return;
      this.applySummary(snapshot);
    } catch {
      /* 服务不可达/重启中：保持当前文本 */
    }
    // 阅读视图仍在且服务已配置 → 继续下一轮慢刷新。
    this.scheduleSlowSummary();
  }

  /** 整体进度静态文本（如「解析 12/215 · 失败 1」）。 */
  applySummary(snapshot) {
    if (!snapshot || this.serviceConfigured !== true) {
      this.hideSummary();
      this.hideBatchStatus();
      return;
    }
    const parts = [`解析 ${snapshot.succeeded}/${snapshot.total}`];
    if (snapshot.failed > 0) parts.push(`失败 ${snapshot.failed}`);
    if (snapshot.running > 0) parts.push(`解析中 ${snapshot.running}`);
    if (snapshot.queued > 0) parts.push(`排队 ${snapshot.queued}`);
    this.summaryEl.textContent = parts.join(' · ');
    this.summaryEl.hidden = false;
    // 批量操作进度（Issue #36）：完成数量与失败页数。
    this.renderBatchStatus(snapshot.batch ?? null);
  }

  /* ---------------- 批量重新解析（Issue #36） ---------------- */

  /** 隐藏批量状态行并恢复按钮可用。 */
  hideBatchStatus() {
    if (!this.batchStatusEl) return;
    this.batchStatusEl.textContent = '';
    this.batchStatusEl.hidden = true;
    this.setBatchButtonsEnabled(true);
  }

  setBatchButtonsEnabled(enabled) {
    if (this.batchRetryButton) this.batchRetryButton.disabled = !enabled;
    if (this.batchReparseAllButton) this.batchReparseAllButton.disabled = !enabled;
  }

  /**
   * 批量进度状态行：进行中/完成后展示「完成 x/y · 失败 n」；批量进行中按钮禁用，
   * 完成后恢复可用（保留最终计数直到下一个批量/离开阅读视图）。
   */
  renderBatchStatus(batch) {
    if (!this.batchStatusEl) return;
    if (!batch) return; // 无批量信息：保持现状（短提示/上次结果不被清掉）
    const label = BATCH_KIND_LABELS[batch.kind] ?? batch.kind;
    const parts = [`${label}：完成 ${batch.completed}/${batch.total}`];
    if (batch.failed > 0) parts.push(`失败 ${batch.failed}`);
    this.batchStatusEl.textContent = parts.join(' · ');
    this.batchStatusEl.hidden = false;
    clearTimeout(this.batchNoticeTimer);
    this.batchNoticeTimer = 0;
    this.setBatchButtonsEnabled(batch.done === true);
  }

  /** 批量无操作短提示（如「没有运行失败且无解析结果的页」），数秒后自动消失。 */
  showBatchNotice(text) {
    if (!this.batchStatusEl) return;
    this.batchStatusEl.textContent = text;
    this.batchStatusEl.hidden = false;
    clearTimeout(this.batchNoticeTimer);
    this.batchNoticeTimer = setTimeout(() => {
      this.batchNoticeTimer = 0;
      this.hideBatchStatus();
    }, BATCH_NOTICE_MS);
  }

  /** 仅解析失败页（Issue #36）：严格选择运行失败且无任何解析结果的页置顶重试。 */
  async startRetryFailedBatch() {
    if (!this.docId || this.serviceConfigured !== true) return;
    const generation = this.generation;
    let body;
    try {
      body = await retryFailedPages(this.docId, this.page);
    } catch (err) {
      if (generation !== this.generation) return;
      this.showBatchNotice(`发起失败页重试失败：${err.message}`);
      return;
    }
    if (generation !== this.generation) return;
    if (body?.batch) {
      this.renderBatchStatus(body.batch);
      this.refreshSummary();
      // 当前页可能属于批量（如其重试/重解析）：拉起一次状态轮询以便完成后就地刷新。
      this.refreshStatus(generation).catch(() => {});
      return;
    }
    this.showBatchNotice('没有运行失败且无解析结果的页');
  }

  /** 全部重新解析（Issue #36）：经确认对话框后逐页重新解析整份 PDF。 */
  async startReparseAllBatch() {
    if (!this.docId || this.serviceConfigured !== true) return;
    const generation = this.generation;
    let body;
    try {
      body = await reparseAllPages(this.docId, this.page);
    } catch (err) {
      if (generation !== this.generation) return;
      this.showBatchNotice(`发起全部重新解析失败：${err.message}`);
      return;
    }
    if (generation !== this.generation) return;
    this.renderBatchStatus(body?.batch ?? null);
    this.refreshSummary();
    // 当前页属于批量（重解析）：拉起一次状态轮询，完成后就地刷新新内容。
    this.refreshStatus(generation).catch(() => {});
  }

  /* ---------------- 结果加载与内容渲染 ---------------- */

  async loadResult(generation, { keepState = false } = {}) {
    const { docId, page } = this;
    let result;
    try {
      ({ parse: result } = await fetchParseResult(docId, page));
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState('failed', `获取解析结果失败：${err.message}`);
      this.refreshSummary();
      return;
    }
    if (generation !== this.generation) return;
    // keepState（重新解析失败，Issue #9）：保留失败状态条目，仅渲染保留的原解析内容。
    if (!keepState) this.setState('succeeded');
    this.parseId = result.parseId ?? null;
    this.renderResult(result);
    // 完成事件：刷新一次整体进度。
    this.refreshSummary();
  }

  /**
   * 结果渲染分发（Issue #35）：解析记录携带布局数据（Heron 原始区域 + 行级文字
   * 单元）时渲染区域树；旧版解析成果继续以块列表呈现，并提示可重新解析。
   */
  renderResult(result) {
    if (result?.layout && Array.isArray(result.layout.regions)) {
      this.renderTree(result.layout, result.blocks ?? []);
    } else {
      this.renderBlocks(result?.blocks ?? [], { legacyHint: true });
    }
  }

  renderBlocks(blocks, { legacyHint = false } = {}) {
    this.clearContent();
    const fragment = document.createDocumentFragment();
    if (legacyHint) {
      // 旧版解析成果（无布局数据）：可读性保持，提示可重新解析获得区域树视图。
      const hint = document.createElement('p');
      hint.className = 'parse-legacy-hint';
      hint.textContent = '旧版解析结果：缺少行级文字与原始区域数据，可重新解析本页以获得区域树视图。';
      fragment.append(hint);
    }
    let count = 0;
    for (const block of blocks ?? []) {
      const node = this.renderBlock(block);
      if (node) {
        fragment.append(node);
        count += 1;
      }
    }
    if (count === 0) {
      const empty = document.createElement('p');
      empty.className = 'parse-empty';
      empty.textContent = '本页没有可展示的解析内容。';
      fragment.append(empty);
    }
    this.blocksEl.append(fragment);
    this.notifyBlocksChanged();
  }

  /* ---------------- 区域树（Issue #35） ---------------- */

  /**
   * 区域树渲染：右侧以「区域节点 → 行级文字单元（缩进一级）」组织（验收 2/3/4）：
   * - 区域沿用 Docling 阅读顺序；区域节点只显示简洁类别，置信度等在详情；
   * - furniture（页眉/页脚/页码等）默认折叠，展开后可查看与定位；
   * - 未归属文字统一放在有归属内容之后；
   * - 未映射到任何区域的块照常展示（缺位置内容不丢，沿用既有块渲染）。
   */
  renderTree(layout, blocks) {
    this.clearContent();
    const fragment = document.createDocumentFragment();
    const regions = Array.isArray(layout.regions) ? layout.regions : [];
    const units = Array.isArray(layout.textUnits) ? layout.textUnits : [];
    const blocksById = new Map((blocks ?? []).map((block) => [block?.id, block]));
    const unitsByRegionId = new Map();
    const unassignedUnits = [];
    for (const unit of units) {
      if (!unit) continue;
      if (unit.regionId) {
        const list = unitsByRegionId.get(unit.regionId) ?? [];
        list.push(unit);
        unitsByRegionId.set(unit.regionId, list);
      } else {
        unassignedUnits.push(unit);
      }
    }
    const mappedBlockIds = new Set(regions.flatMap((region) => region?.blockIds ?? []));
    // 同一块只在首个映射区域/单元上提供翻译入口（列表块可跨多个区域）。
    this.treeSeenBlockIds = new Set();

    const furnitureRegions = regions.filter((region) => region?.layer === 'furniture');
    const bodyRegions = regions.filter((region) => region?.layer !== 'furniture');
    if (furnitureRegions.length > 0) {
      fragment.append(this.renderFurnitureGroup(furnitureRegions, unitsByRegionId));
    }
    for (const region of bodyRegions) {
      fragment.append(this.renderRegionNode(region, unitsByRegionId, blocksById));
    }
    if (unassignedUnits.length > 0) {
      fragment.append(this.renderUnassignedGroup(unassignedUnits, blocksById));
    }
    // 未归属到任何区域的块照常展示（缺位置内容仍可阅读查询，Issue #1 契约）。
    for (const block of blocks ?? []) {
      if (mappedBlockIds.has(block?.id)) continue;
      const node = this.renderBlock(block);
      if (node) fragment.append(node);
    }
    if (fragment.childElementCount === 0) {
      const empty = document.createElement('p');
      empty.className = 'parse-empty';
      empty.textContent = '本页没有可展示的解析内容。';
      fragment.append(empty);
    }
    this.blocksEl.append(fragment);
    this.treeSeenBlockIds = null;
    this.notifyBlocksChanged();
  }

  regionCategory(label) {
    return REGION_CATEGORIES[label] ?? (label || '区域');
  }

  /** 区域节点：简洁类别 + 详情（置信度/原始框）+ 行级文字单元缩进展示。 */
  renderRegionNode(region, unitsByRegionId, blocksById) {
    const el = document.createElement('div');
    el.className = `parse-region parse-region-${region.layer === 'furniture' ? 'furniture' : 'body'}`;
    el.dataset.regionId = region.id ?? '';
    el.dataset.kind = 'region';
    el.dataset.regionLabel = region.label ?? '';
    el.dataset.hasPosition = region.bbox ? 'true' : 'false';
    if (region.bbox) el.dataset.bbox = JSON.stringify(region.bbox);
    if (typeof region.confidence === 'number') {
      el.dataset.confidence = String(region.confidence);
    }
    const blockIds = Array.isArray(region.blockIds) ? region.blockIds : [];
    if (blockIds.length > 0) el.dataset.blockIds = JSON.stringify(blockIds);
    const primaryBlockId = blockIds[0] ?? null;
    // 译文锚点：translator 据此把译文卡片放到对应区域旁。
    if (primaryBlockId) el.dataset.blockId = primaryBlockId;

    const units = unitsByRegionId.get(region.id) ?? [];
    const isPictureRegion = region.label === 'picture';

    const head = document.createElement('div');
    head.className = 'region-head';
    const label = document.createElement('span');
    label.className = 'region-label';
    label.textContent = this.regionCategory(region.label);
    head.append(label);

    // 置信度等识别信息置于详情（默认收起）：不重复拼接全文。
    const infoButton = document.createElement('button');
    infoButton.type = 'button';
    infoButton.className = 'region-info-button';
    infoButton.textContent = '详情';
    infoButton.title = '区域识别详情（Heron 原始预测）';
    const details = this.renderRegionDetails(region);
    infoButton.addEventListener('click', (event) => {
      event.stopPropagation(); // 不触发联动定位
      details.hidden = !details.hidden;
    });
    head.append(infoButton);

    // 区域翻译入口（Issue #36）：区域内有行级文字即可整区域翻译（含图片区域图注）。
    if (units.some((unit) => (unit?.text ?? '').trim())) {
      const translate = document.createElement('button');
      translate.type = 'button';
      translate.className = 'block-translate-button';
      translate.textContent = '翻译';
      translate.title = '翻译此区域全部文字（MiniMax-M3.1-Flash → 中文）';
      translate.dataset.translateRegionButton = 'true';
      translate.dataset.regionId = region.id ?? '';
      head.append(translate);
    }
    el.append(head, details);

    // 图片区域的裁剪资源（Issue #36）：优先区域映射图片块的内嵌 data URI（Docling
    // 自原页渲染裁剪）；缺失时使用服务端按区域原始框生成的原页裁剪（region.crop，
    // 覆盖矢量图等情形）；两者都不可用（位置无效/资源不可访问）才降级占位。
    // 非图片区域映射到图片块时照常附图（既有行为）。
    if (isPictureRegion) {
      const blockCropUri = blockIds
        .map((id) => blocksById.get(id))
        .find((block) => block?.kind === 'image' && block.image?.uri)?.image?.uri;
      el.append(this.renderCrop(blockCropUri ?? region.crop?.uri ?? null));
    } else {
      for (const blockId of blockIds) {
        const block = blocksById.get(blockId);
        if (block?.kind === 'image') el.append(this.renderImage(block));
      }
    }

    if (isPictureRegion && units.length > 0) {
      // 图中文字默认折叠（Issue #36）：展开后可查看、查词与双向定位；
      // 复用内容层展开机制（原页覆盖框点击先展开再滚动定位）。
      el.append(this.renderImageTextSection(region, units, blocksById));
    } else {
      const unitsEl = document.createElement('div');
      unitsEl.className = 'region-units';
      for (const unit of units) {
        unitsEl.append(this.renderTextUnit(unit, blocksById));
      }
      if (unitsEl.childElementCount === 0) {
        const none = document.createElement('p');
        none.className = 'region-no-units';
        none.textContent = '（此区域没有提取到行级文字）';
        unitsEl.append(none);
      }
      el.append(unitsEl);
    }
    return el;
  }

  /** 区域详情：Heron 原始类别、置信度与原始框（验收 1/3：后处理不覆盖原始框）。 */
  renderRegionDetails(region) {
    const details = document.createElement('div');
    details.className = 'region-details';
    details.hidden = true;
    const parts = [`类别 ${region.label ?? '?'}`];
    if (typeof region.confidence === 'number') {
      parts.push(`置信度 ${(region.confidence * 100).toFixed(1)}%`);
    }
    if (region.bbox) {
      const { l, t, r, b } = region.bbox;
      parts.push(
        `原始框 (${l}, ${t}) – (${r}, ${b})${region.bbox.coordOrigin ? ` · ${region.bbox.coordOrigin}` : ''}`,
      );
    } else {
      parts.push('无可用位置');
    }
    details.textContent = parts.join(' · ');
    return details;
  }

  /** 行级文字单元（提取阶段原始行边界；自身 bbox 参与原页文字层联动）。 */
  renderTextUnit(unit, blocksById) {
    const el = document.createElement('div');
    el.className = 'parse-text-unit';
    el.dataset.textUnitId = unit.id ?? '';
    el.dataset.kind = 'text-unit';
    if (unit.regionId) el.dataset.regionId = unit.regionId;
    el.dataset.hasPosition = unit.bbox ? 'true' : 'false';
    if (unit.bbox) el.dataset.bbox = JSON.stringify(unit.bbox);
    const blockId = unit.blockId ?? null;
    if (blockId) el.dataset.blockId = blockId;
    const text = markQueryText(document.createElement('span'));
    text.className = 'unit-text';
    renderWordSpans(text, unit.text ?? '');
    el.append(text);
    // 未归属文字的块没有区域节点承载翻译按钮：单元自身提供（同一块仅首个单元提供）。
    if (
      !unit.regionId &&
      blockId &&
      !this.treeSeenBlockIds.has(blockId) &&
      TRANSLATABLE_KINDS.has(blocksById?.get(blockId)?.kind)
    ) {
      this.treeSeenBlockIds.add(blockId);
      const translate = document.createElement('button');
      translate.type = 'button';
      translate.className = 'block-translate-button';
      translate.textContent = '翻译';
      translate.title = '翻译此内容（MiniMax-M3.1-Flash → 中文）';
      translate.dataset.translateBlockButton = 'true';
      el.append(translate);
    }
    return el;
  }

  /**
   * 图中文字折叠层（Issue #36）：图片区域的原页裁剪图下方的可展开文字。
   * 展开后行级单元可查看、查词与双向定位；data-layer 以区域 id 唯一命名，
   * 原页覆盖框点击定位时经 LAYER_EXPAND_EVENT 先展开再滚动（与 furniture 同机制）。
   */
  renderImageTextSection(region, units, blocksById) {
    const section = document.createElement('section');
    section.className = 'parse-layer parse-image-text';
    section.dataset.layer = `image-text:${region.id ?? ''}`;
    section.dataset.collapsed = 'true';
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'layer-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    const title = document.createElement('span');
    title.className = 'layer-title';
    title.textContent = '图中文字';
    const count = document.createElement('span');
    count.className = 'layer-count';
    count.textContent = `${units.length} 行文字`;
    const chevron = document.createElement('span');
    chevron.className = 'layer-chevron';
    chevron.textContent = '▸';
    toggle.append(title, count, chevron);
    const body = document.createElement('div');
    body.className = 'layer-body';
    body.hidden = true;
    toggle.addEventListener('click', () => {
      const collapsed = section.dataset.collapsed === 'true';
      section.dataset.collapsed = collapsed ? 'false' : 'true';
      body.hidden = !collapsed;
      toggle.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
      chevron.textContent = collapsed ? '▾' : '▸';
    });
    for (const unit of units) {
      body.append(this.renderTextUnit(unit, blocksById));
    }
    section.append(toggle, body);
    return section;
  }

  /**
   * 展开指定内容层（联动定位请求）：仅当该层处于折叠态时展开，与层内切换按钮
   * 的展开逻辑保持同一组状态同步（data-collapsed / hidden / aria-expanded / chevron）。
   */
  expandLayer(layer) {
    const section = this.blocksEl.querySelector(`.parse-layer[data-layer="${escapeSelector(layer)}"]`);
    if (!section || section.dataset.collapsed !== 'true') return; // 已展开：幂等无操作
    section.dataset.collapsed = 'false';
    const body = section.querySelector('.layer-body');
    if (body) body.hidden = false;
    const toggle = section.querySelector('.layer-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
    const chevron = section.querySelector('.layer-chevron');
    if (chevron) chevron.textContent = '▾';
  }

  /** furniture 层（页眉/页脚/页码等）：默认折叠，展开后可查看与定位（验收 5）。 */
  renderFurnitureGroup(regions, unitsByRegionId) {
    const section = document.createElement('section');
    section.className = 'parse-layer parse-furniture';
    section.dataset.layer = 'furniture';
    section.dataset.collapsed = 'true';
    const unitCount = regions.reduce((sum, region) => sum + (unitsByRegionId.get(region.id)?.length ?? 0), 0);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'layer-toggle';
    toggle.setAttribute('aria-expanded', 'false');
    const title = document.createElement('span');
    title.className = 'layer-title';
    title.textContent = '版面装饰（页眉页脚 / 页码）';
    const count = document.createElement('span');
    count.className = 'layer-count';
    count.textContent = `${regions.length} 个区域 · ${unitCount} 行文字`;
    const chevron = document.createElement('span');
    chevron.className = 'layer-chevron';
    chevron.textContent = '▸';
    toggle.append(title, count, chevron);
    const body = document.createElement('div');
    body.className = 'layer-body';
    body.hidden = true;
    toggle.addEventListener('click', () => {
      const collapsed = section.dataset.collapsed === 'true';
      section.dataset.collapsed = collapsed ? 'false' : 'true';
      body.hidden = !collapsed;
      toggle.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
      chevron.textContent = collapsed ? '▾' : '▸';
    });
    for (const region of regions) {
      body.append(this.renderRegionNode(region, unitsByRegionId, new Map()));
    }
    section.append(toggle, body);
    return section;
  }

  /** 未归属文字组：统一放在有归属内容之后（验收 4）。 */
  renderUnassignedGroup(units, blocksById) {
    const section = document.createElement('section');
    section.className = 'parse-layer parse-unassigned';
    section.dataset.layer = 'unassigned';
    const title = document.createElement('div');
    title.className = 'layer-title';
    title.textContent = '未归属文字';
    const body = document.createElement('div');
    body.className = 'layer-body';
    for (const unit of units) {
      body.append(this.renderTextUnit(unit, blocksById));
    }
    section.append(title, body);
    return section;
  }

  renderBlock(block) {
    const wrapper = document.createElement('div');
    wrapper.className = `parse-block parse-block-${block.kind}`;
    wrapper.dataset.blockId = block.id ?? '';
    wrapper.dataset.kind = block.kind;
    wrapper.dataset.hasPosition = block.bbox ? 'true' : 'false';
    // 原始 bbox（PDF 坐标）随 DOM 提供，联动层按当前渲染缩放换算覆盖位置。
    if (block.bbox) wrapper.dataset.bbox = JSON.stringify(block.bbox);

    let inner;
    switch (block.kind) {
      case 'heading':
        inner = document.createElement(block.level === 1 ? 'h3' : 'h4');
        inner.className = 'parse-heading';
        markQueryText(inner);
        renderWordSpans(inner, block.text);
        break;
      case 'paragraph':
        inner = document.createElement('p');
        inner.className = 'parse-paragraph';
        markQueryText(inner);
        renderWordSpans(inner, block.text);
        break;
      case 'list': {
        inner = document.createElement(block.ordered ? 'ol' : 'ul');
        inner.className = 'parse-list';
        for (const item of block.items ?? []) {
          const li = document.createElement('li');
          markQueryText(li);
          renderWordSpans(li, item);
          inner.append(li);
        }
        break;
      }
      case 'table':
        inner = this.renderTable(block);
        break;
      case 'image':
        inner = this.renderImage(block);
        break;
      default:
        return null;
    }
    wrapper.append(inner);
    // 内容块翻译入口（Issue #8）：标题/段落/列表/表格可整块翻译；图片无文本不提供。
    if (
      block.kind === 'heading' ||
      block.kind === 'paragraph' ||
      block.kind === 'list' ||
      block.kind === 'table'
    ) {
      const translate = document.createElement('button');
      translate.type = 'button';
      translate.className = 'block-translate-button';
      translate.textContent = '翻译';
      translate.title = '翻译此内容块（MiniMax-M3.1-Flash → 中文）';
      translate.dataset.translateBlockButton = 'true';
      wrapper.append(translate);
    }
    return wrapper;
  }

  renderTable(block) {
    const table = document.createElement('table');
    table.className = 'parse-table';
    const rows = block.rows ?? [];
    const bodyRows = block.columnHeader ? rows.slice(1) : rows;
    if (block.columnHeader && rows.length > 0) {
      const thead = document.createElement('thead');
      const tr = document.createElement('tr');
      for (const cell of rows[0]) {
        const th = document.createElement('th');
        markQueryText(th);
        renderWordSpans(th, cell);
        tr.append(th);
      }
      thead.append(tr);
      table.append(thead);
    }
    const tbody = document.createElement('tbody');
    for (const row of bodyRows) {
      const tr = document.createElement('tr');
      for (const cell of row ?? []) {
        const td = document.createElement('td');
        markQueryText(td);
        renderWordSpans(td, cell);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    return table;
  }

  /**
   * 图片区域的裁剪图（Issue #36）：uri 可为区域映射图片块的内嵌 data URI
   * （Docling 原页裁剪）或服务端按区域原始框生成的裁剪（region.crop）；
   * 均不可用（位置无效/资源不可访问）时占位降级。
   */
  renderCrop(uri) {
    const figure = document.createElement('figure');
    figure.className = 'parse-figure region-crop';
    if (uri) {
      const img = document.createElement('img');
      img.className = 'parse-image';
      img.src = uri;
      img.alt = '原页裁剪图（图片区域）';
      figure.append(img);
    } else {
      const placeholder = document.createElement('p');
      placeholder.className = 'parse-placeholder';
      placeholder.textContent = '（图片资源不可用）';
      figure.append(placeholder);
    }
    return figure;
  }

  /** 图片资源渲染（非图片区域的图片块与旧版块列表）。 */
  renderImage(block) {
    const figure = document.createElement('figure');
    figure.className = 'parse-figure';
    const uri = block.image?.uri;
    if (uri) {
      const img = document.createElement('img');
      img.className = 'parse-image';
      img.src = uri;
      img.alt = '解析图片资源';
      figure.append(img);
    } else {
      const placeholder = document.createElement('p');
      placeholder.className = 'parse-placeholder';
      placeholder.textContent = '（图片资源不可用）';
      figure.append(placeholder);
    }
    return figure;
  }
}
