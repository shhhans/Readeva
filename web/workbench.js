import {
  uploadWorkbenchDocument,
  workbenchFileUrl,
  requestWorkbenchRun,
  fetchWorkbenchRunStatus,
  fetchWorkbenchRunResult,
  fetchParseService,
} from './api.js';
import { PdfViewer } from './pdf-viewer.js';
import { WorkbenchOverlay } from './workbench-overlay.js';

/**
 * Docling 解析实验台（Issue #30，父规格 #29）：独立于阅读器的单页解析与 bbox 检查。
 *
 * - 选择本地 PDF（实验 tmp 副本，不入书库）→ PDF.js 渲染原页、翻页浏览；
 *   **翻页只浏览，不触发解析**；点击「运行当前页」只提交当前浏览页；
 * - 一次只运行一个实验：运行中禁用再次运行（服务端 409 兑底）；显示状态、
 *   耗时与失败原因；失败后可再次运行；
 * - 运行绑定提交时的页面：结果按服务端返回的归属页（run.page）渲染，
 *   运行中翻页不会把返回结果覆盖到其他页，翻回后仍可见；
 * - 左侧原页覆盖最终内容块 bbox 与编号；点击高亮，右侧显示完整文字、类型和编号；
 * - 可切换底层文字单元 bbox 并检查对应文字；实际输出未提供时明确提示，
 *   缺少位置的项照常展示文字（不阻止文字检查）。
 */

const POLL_INTERVAL_MS = 300;
const POLL_MAX_MS = 10 * 60 * 1000;
const ELAPSED_TICK_MS = 250;

const state = {
  doc: null, // { id, name, pageCount, sha256 }
  viewer: null,
  overlay: null,
  run: null, // 最近一次运行 { runId, page, status, durationMs, error, ... }
  results: new Map(), // 归属页 → 运行结果（run.page 固定，翻页不串页）
  layer: 'blocks', // 'blocks'（最终内容块）| 'units'（底层文字单元）
  selection: null, // { layer, id }
  serviceConfigured: null,
  pollTimer: 0,
  pollDeadline: 0,
  elapsedTimer: 0,
};

const $ = (selector) => document.querySelector(selector);

function showStatus(text) {
  const el = $('#workbench-status');
  el.textContent = text;
  el.hidden = !text;
}

/* ---------------- 文案 ---------------- */

const BLOCK_TYPE_LABELS = {
  heading: '标题',
  paragraph: '段落',
  list: '列表',
  table: '表格',
  image: '图片',
};

function blockTypeLabel(kind) {
  return BLOCK_TYPE_LABELS[kind] ?? kind ?? '未知';
}

/** 内容块的完整文字（与块结构对应；图片无文本）。 */
function blockFullText(block) {
  switch (block?.kind) {
    case 'heading':
    case 'paragraph':
      return typeof block.text === 'string' ? block.text : '';
    case 'list':
      return (Array.isArray(block.items) ? block.items : []).join('\n');
    case 'table': {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      return rows.map((row) => (Array.isArray(row) ? row.join('\t') : '')).join('\n');
    }
    case 'image':
      return '（图片资源，无文本）';
    default:
      return '';
  }
}

function unitTypeLabel(unit) {
  const label = unit.label ?? 'text';
  return unit.layer === 'furniture' ? `${label} · 版面装饰` : label;
}

/** 当前层级下用于覆盖与检查的项列表（缺位置的项保留，无覆盖框但可检查文字）。 */
function buildItems(result, layer) {
  if (layer === 'units') {
    return (result.textUnits ?? []).map((unit) => ({
      id: unit.id,
      number: (unit.order ?? 0) + 1,
      type: unitTypeLabel(unit),
      text: typeof unit.text === 'string' ? unit.text : '',
      bbox: unit.bbox ?? null,
    }));
  }
  return (result.blocks ?? []).map((block) => ({
    id: block.id,
    number: (block.order ?? 0) + 1,
    type: blockTypeLabel(block.kind),
    text: blockFullText(block),
    bbox: block.bbox ?? null,
  }));
}

/* ---------------- 面板渲染 ---------------- */

/** 当前浏览页的运行结果（按归属页取，不按提交时的浏览意图）。 */
function resultForViewingPage() {
  if (!state.doc || !state.viewer) return null;
  return state.results.get(state.viewer.page) ?? null;
}

function renderDocHeader() {
  const el = $('#workbench-doc-name');
  el.textContent = state.doc ? `${state.doc.name} · ${state.doc.pageCount} 页` : '';
}

function renderRunCard() {
  const badge = $('#wb-run-badge');
  const title = $('#wb-run-title');
  const meta = $('#wb-run-meta');
  const error = $('#wb-run-error');
  const run = state.run;

  updateRunButton();
  if (state.serviceConfigured === false) {
    $('#wb-service-hint').hidden = false;
  } else {
    $('#wb-service-hint').hidden = true;
  }

  meta.hidden = true;
  error.hidden = true;
  if (!run) {
    badge.hidden = true;
    badge.className = 'wb-run-badge';
    title.textContent = '尚未运行';
    return;
  }
  badge.hidden = false;
  badge.className = `wb-run-badge wb-run-${run.status}`;
  if (run.status === 'running') {
    badge.textContent = '运行中';
    title.textContent = `正在解析第 ${run.page} 页…（运行绑定提交时的页面，翻页不影响结果归属）`;
  } else if (run.status === 'succeeded') {
    badge.textContent = '成功';
    title.textContent = `第 ${run.page} 页解析成功`;
    meta.textContent = `耗时 ${run.durationMs} ms · 结果已归属第 ${run.page} 页 · ${run.runId}`;
    meta.hidden = false;
  } else {
    badge.textContent = '失败';
    title.textContent = `第 ${run.page} 页解析失败`;
    error.textContent = `失败原因：${run.error ?? '原因未知'}`;
    error.hidden = false;
    meta.textContent = `耗时 ${run.durationMs} ms · 可调整后再次运行 · ${run.runId}`;
    meta.hidden = false;
  }
}

/** 运行中的实时耗时（客户端计时；完成后的耗时以服务端返回为准）。 */
function renderElapsed() {
  if (!state.run || state.run.status !== 'running') return;
  const elapsed = Date.now() - state.run.startedAtMs;
  $('#wb-run-meta').textContent = `已运行 ${(elapsed / 1000).toFixed(1)} s · 第 ${state.run.page} 页 · ${state.run.runId}`;
  $('#wb-run-meta').hidden = false;
}

function updateRunButton() {
  const button = $('#wb-run');
  const busy = state.run?.status === 'running';
  button.disabled =
    busy || !state.doc || state.serviceConfigured === false || !state.viewer?.pdf;
  button.textContent = busy ? '运行中…' : '运行当前页';
}

function renderSelectionDetail() {
  const result = resultForViewingPage();
  const detail = $('#wb-detail');
  const selection = state.selection;
  if (!result || !selection) {
    detail.hidden = true;
    return;
  }
  const items = buildItems(result, selection.layer);
  const item = items.find((i) => i.id === selection.id);
  if (!item) {
    detail.hidden = true;
    return;
  }
  $('#wb-detail-number').textContent =
    selection.layer === 'units' ? `第 ${item.number} 单元` : `第 ${item.number} 块`;
  $('#wb-detail-type').textContent = item.type;
  const position = $('#wb-detail-position');
  if (item.bbox) {
    position.textContent = '有位置';
    position.title = `bbox: ${JSON.stringify(item.bbox)}`;
    position.dataset.hasPosition = 'true';
  } else {
    position.textContent = '无位置（不阻止文字检查）';
    position.title = '该解析项未提供页面位置，无法在原页上定位，但文字仍可检查';
    position.dataset.hasPosition = 'false';
  }
  position.hidden = false;
  const textEl = $('#wb-detail-text');
  textEl.textContent = item.text || '（无文字内容）';
  textEl.hidden = false;
  detail.hidden = false;
}

/** 渲染右侧检查面板 + 左侧覆盖层（当前浏览页的运行结果 × 当前层级）。 */
function renderInspection() {
  const result = resultForViewingPage();
  const inspect = $('#wb-inspect');
  const notice = $('#wb-page-notice');
  const itemsEl = $('#wb-items');
  const detail = $('#wb-detail');
  const unavailable = $('#wb-units-unavailable');
  const layerToggle = $('#wb-layer-toggle');

  // 选择随内容重建失效（翻页/层级切换/新结果）。
  state.selection = null;
  detail.hidden = true;
  unavailable.hidden = true;

  if (!result) {
    inspect.hidden = true;
    notice.textContent = state.doc
      ? `第 ${state.viewer?.page ?? '?'} 页还没有运行结果：翻页只浏览，不自动解析；点击「运行当前页」解析当前页。`
      : '选择本地 PDF 后，点击「运行当前页」解析当前浏览页。';
    notice.hidden = false;
    state.overlay?.render([]);
    return;
  }

  inspect.hidden = false;
  notice.hidden = true;
  const unitsAvailable = (result.textUnits ?? []).length > 0;
  if (state.layer === 'units' && !unitsAvailable) {
    // 实际输出未提供底层文字单元：明确提示（与「有单元但缺位置」区分）。
    layerToggle.hidden = false;
    itemsEl.replaceChildren();
    itemsEl.hidden = true;
    unavailable.hidden = false;
    state.overlay?.render([]);
    return;
  }

  unavailable.hidden = true;
  layerToggle.hidden = false;
  itemsEl.hidden = false;
  const items = buildItems(result, state.layer);
  state.overlay?.render(items.filter((item) => item.bbox));

  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const node = document.createElement('div');
    node.className = 'wb-item';
    node.dataset.itemId = item.id;
    node.dataset.layer = state.layer;
    node.dataset.hasPosition = item.bbox ? 'true' : 'false';

    const head = document.createElement('div');
    head.className = 'wb-item-head';
    const num = document.createElement('span');
    num.className = 'wb-item-num';
    num.textContent = String(item.number);
    const type = document.createElement('span');
    type.className = 'wb-item-type';
    type.textContent = item.type;
    head.append(num, type);
    if (!item.bbox) {
      const tag = document.createElement('span');
      tag.className = 'wb-item-noposition';
      tag.textContent = '无位置';
      head.append(tag);
    }
    const text = document.createElement('p');
    text.className = 'wb-item-text';
    const preview = item.text.length > 120 ? `${item.text.slice(0, 120)}…` : item.text;
    text.textContent = preview || '（无文字内容）';
    text.title = item.text;
    node.append(head, text);
    node.addEventListener('click', () => selectItem(item.id, { fromList: true }));
    fragment.append(node);
  }
  itemsEl.replaceChildren(fragment);
  renderSelectionDetail();
}

/** 选中检查项：覆盖层高亮 + 右侧详情（完整文字/类型/编号）。 */
function selectItem(id, { fromList = false } = {}) {
  if (!id) return;
  state.selection = { layer: state.layer, id };
  state.overlay?.setSelected(id);
  if (fromList) {
    // 点击右侧列表项 → 原页定位到对应覆盖框；无覆盖框（缺位置）时仅高亮列表。
    state.overlay?.scrollToItem(id);
  }
  for (const node of $('#wb-items').querySelectorAll('.wb-item')) {
    node.classList.toggle('active', node.dataset.itemId === id);
  }
  renderSelectionDetail();
  if (fromList) {
    $('#wb-detail').scrollIntoView({ block: 'nearest' });
  }
}

/* ---------------- 运行流程 ---------------- */

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = 0;
  clearInterval(state.elapsedTimer);
  state.elapsedTimer = 0;
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(() => pollOnce().catch(() => {}), POLL_INTERVAL_MS);
}

async function pollOnce() {
  const run = state.run;
  if (!run || run.status !== 'running') return;
  if (Date.now() > state.pollDeadline) {
    stopPolling();
    run.status = 'failed';
    run.error = '运行超过 10 分钟未完成，已停止轮询';
    run.durationMs = Date.now() - run.startedAtMs;
    renderRunCard();
    return;
  }
  let payload;
  try {
    payload = await fetchWorkbenchRunStatus(run.runId);
  } catch {
    // 服务可能正在重启：继续轮询直至超时。
    schedulePoll();
    return;
  }
  if (!state.run || state.run.runId !== run.runId) return;
  const server = payload.run;
  run.status = server.status;
  if (server.status === 'succeeded') {
    stopPolling();
    run.durationMs = server.durationMs;
    run.finishedAt = server.finishedAt;
    await loadRunResult(run);
    return;
  }
  if (server.status === 'failed') {
    stopPolling();
    run.durationMs = server.durationMs;
    run.error = server.error ?? '原因未知';
    renderRunCard();
    return;
  }
  schedulePoll();
}

/** 取回结果并按服务端归属页（run.page）保存——翻页不串页的关键：结果只落到
 * 归属页；当前浏览页匹配时才立即渲染。 */
async function loadRunResult(run) {
  try {
    const { run: result } = await fetchWorkbenchRunResult(run.runId);
    state.results.set(result.page, result);
  } catch (err) {
    showStatus(`获取运行结果失败：${err.message}`);
  }
  renderRunCard();
  if (state.viewer?.page === run.page) {
    renderInspection();
  }
}

async function startRun() {
  if (!state.doc || !state.viewer?.pdf) return;
  if (state.run?.status === 'running') return; // 一次只运行一个实验
  // 绑定提交时的页面身份：以点击运行那一刻的浏览页为准。
  const page = state.viewer.page;
  try {
    const { run } = await requestWorkbenchRun(state.doc.id, page);
    state.run = {
      ...run,
      status: run.status ?? 'running',
      startedAtMs: Date.now(),
    };
    state.pollDeadline = Date.now() + POLL_MAX_MS;
    renderRunCard();
    renderElapsed();
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = setInterval(renderElapsed, ELAPSED_TICK_MS);
    schedulePoll();
  } catch (err) {
    if (err.status === 409) {
      showStatus('已有实验正在运行：一次只运行一个实验，请等待当前运行结束后再次运行。');
      return;
    }
    showStatus(`发起运行失败：${err.message}`);
  }
}

/* ---------------- 文档选择与翻页 ---------------- */

async function resetExperimentState() {
  stopPolling();
  state.run = null;
  state.results = new Map();
  state.selection = null;
  state.layer = 'blocks';
  const blocksRadio = document.querySelector('input[name="wb-layer"][value="blocks"]');
  if (blocksRadio) blocksRadio.checked = true;
  state.overlay?.reset();
}

async function handleFileSelected(file) {
  if (!file) return;
  showStatus('正在上传实验 PDF…');
  try {
    const { document: doc } = await uploadWorkbenchDocument(file);
    await resetExperimentState();
    state.doc = doc;
    renderDocHeader();
    const viewer = state.viewer ?? new PdfViewer({
      canvas: $('#wb-pdf-canvas'),
      container: $('#wb-viewer'),
    });
    state.viewer = viewer;
    await viewer.open(workbenchFileUrl(doc.id), { page: 1, zoom: 1 });
    // 适配宽度展示，覆盖层按渲染几何换算 bbox 位置。
    await viewer.fitWidth();
    $('#wb-page-total').textContent = String(doc.pageCount);
    $('#wb-page-input').max = String(doc.pageCount);
    $('#wb-page-input').value = '1';
    showStatus('');
    updateRunButton();
  } catch (err) {
    showStatus(`实验 PDF 上传失败：${err.message}`);
  }
}

async function applyViewerAction(action) {
  if (!state.doc) return;
  const previousPage = state.viewer?.page;
  let result;
  try {
    result = await action();
  } catch {
    return;
  }
  if (!state.viewer?.pdf) return;
  $('#wb-page-input').value = String(result.page);
  // 翻页只浏览、不触发解析；检查面板按新页的归属结果渲染（无结果则提示）。
  if (result.page !== previousPage) {
    renderInspection();
    updateRunButton();
  }
}

/* ---------------- 事件绑定 ---------------- */

$('#workbench-file-input').addEventListener('change', (event) => {
  const file = event.target.files[0] ?? null;
  event.target.value = '';
  handleFileSelected(file);
});

$('#wb-run').addEventListener('click', () => {
  startRun().catch((err) => console.warn('运行实验失败', err));
});

$('#wb-page-prev').addEventListener('click', () => applyViewerAction(() => state.viewer.prevPage()));
$('#wb-page-next').addEventListener('click', () => applyViewerAction(() => state.viewer.nextPage()));

function jumpToInputPage() {
  const input = $('#wb-page-input');
  const value = Math.floor(Number(input.value));
  if (!Number.isFinite(value)) return;
  applyViewerAction(() => state.viewer.goTo(value, state.viewer.zoom));
}

$('#wb-page-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') jumpToInputPage();
});
$('#wb-page-input').addEventListener('change', jumpToInputPage);

document.addEventListener('keydown', (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.prevPage());
  } else if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.nextPage());
  }
});

// 检查层级切换：最终内容块 ↔ 底层文字单元（各自独立编号与覆盖层）。
for (const radio of document.querySelectorAll('input[name="wb-layer"]')) {
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    state.layer = radio.value;
    renderInspection();
  });
}

/* ---------------- 启动 ---------------- */

async function init() {
  state.overlay = new WorkbenchOverlay({
    viewer: $('#wb-viewer'),
    canvas: $('#wb-pdf-canvas'),
    overlay: $('#wb-page-overlay'),
    onSelect: (id) => selectItem(id),
  });
  state.overlay.attach();
  renderInspection();
  renderRunCard();
  try {
    const service = await fetchParseService();
    state.serviceConfigured = Boolean(service.configured);
  } catch {
    state.serviceConfigured = false;
  }
  renderRunCard();
}

init();
