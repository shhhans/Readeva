import {
  uploadWorkbenchDocument,
  workbenchFileUrl,
  requestWorkbenchRun,
  fetchWorkbenchRunStatus,
  fetchWorkbenchRunResult,
  fetchWorkbenchConfig,
  saveWorkbenchExperiment,
  fetchWorkbenchExperiments,
  fetchWorkbenchExperiment,
  workbenchExperimentPageCopyUrl,
  fetchParseService,
} from './api.js';
import { PdfViewer } from './pdf-viewer.js';
import { WorkbenchOverlay } from './workbench-overlay.js';
import { WorkbenchConfigPanel } from './workbench-config.js';
import { WorkbenchExperimentPanel } from './workbench-experiments.js';

/**
 * Docling 解析实验台（Issue #30/#31，父规格 #29）：独立于阅读器的单页解析实验
 * 与实验快照管理。
 *
 * - 选择本地 PDF（实验 tmp 副本，不入书库）→ PDF.js 渲染原页、翻页浏览；
 *   **翻页只浏览，不触发解析**；点击「运行当前页」只提交当前浏览页；
 * - 一次只运行一个实验：运行中禁用再次运行（服务端 409 兑底）；显示状态、
 *   耗时与失败原因；失败后可再次运行；
 * - 运行绑定提交时的页面与**实际生效配置**：配置在点击运行时快照，运行期间
 *   编辑只影响下一次运行；结果卡展示生效参数；
 * - 配置面板：分组控件 + 完整 JSON 双向同步（同一配置），非法配置明确提示；
 * - 运行完成先显示未保存结果；只有手动「保存实验」才持久写入项目 tmp
 *   （不可变快照：内容身份/页码/生效配置/结果/耗时/当页单页 PDF 副本）；
 * - 已保存实验标签（默认页码+时间，可自定义）：切换标签恢复参数、结果与原页
 *   （原页副本；原文档仍在会话中时直接跳页恢复）；快照固定，改参运行产生
 *   新未保存实验，保存时新增标签；可比较已保存实验的参数差异。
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
  // ---- Issue #31：配置与快照 ----
  configPanel: null, // WorkbenchConfigPanel
  experimentsPanel: null, // WorkbenchExperimentPanel
  activeExperiment: null, // 当前打开的已保存实验（含 result 块，供恢复检查）
  snapshotMode: false, // true = 原页展示使用当页单页副本（原文档不在会话中）
  livePage: 1, // 进入快照模式前的浏览页（返回原文档时恢复）
  savedForRunId: null, // 已保存的 runId（防重复保存）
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

/** 当前检查用的结果（优先级：已打开实验 > 未保存运行结果 > 无）。
 * 打开已保存实验时（原文档在会话中）仅当浏览页等于实验页才展示，翻页查看
 * 其他页不串结果；快照模式（原页副本）始终展示该实验结果。 */
function currentInspectionResult() {
  if (state.activeExperiment) {
    if (state.snapshotMode) return state.activeExperiment;
    if (state.viewer && state.viewer.page === state.activeExperiment.page) return state.activeExperiment;
    return null;
  }
  if (!state.doc || !state.viewer) return null;
  return state.results.get(state.viewer.page) ?? null;
}

function renderDocHeader() {
  const el = $('#workbench-doc-name');
  if (state.snapshotMode && state.activeExperiment) {
    const exp = state.activeExperiment;
    el.textContent = `快照原页副本 · ${exp.label}（原页 ${exp.page} · ${exp.document?.name ?? ''}）`;
    return;
  }
  el.textContent = state.doc ? `${state.doc.name} · ${state.doc.pageCount} 页` : '';
}

/** 运行卡：运行状态 / 未保存结果 / 已保存快照三态。 */
function renderRunCard() {
  const badge = $('#wb-run-badge');
  const title = $('#wb-run-title');
  const meta = $('#wb-run-meta');
  const error = $('#wb-run-error');
  const unsavedBadge = $('#wb-unsaved-badge');
  const saveArea = $('#wb-save-area');
  const savedNote = $('#wb-saved-note');
  const effective = $('#wb-effective');
  const backToDoc = $('#wb-back-to-doc');
  const run = state.run;

  updateRunButton();
  if (state.serviceConfigured === false) {
    $('#wb-service-hint').hidden = false;
  } else {
    $('#wb-service-hint').hidden = true;
  }
  backToDoc.hidden = !(state.snapshotMode && state.doc);
  setSnapshotNav();

  meta.hidden = true;
  error.hidden = true;
  unsavedBadge.hidden = true;
  saveArea.hidden = true;
  savedNote.hidden = true;
  effective.hidden = true;

  // 优先级：运行中 > 未保存/已保存结果 > 已打开实验 > 尚未运行。
  if (run && run.status === 'running') {
    badge.hidden = false;
    badge.className = 'wb-run-badge wb-run-running';
    badge.textContent = '运行中';
    title.textContent = `正在解析第 ${run.page} 页…（运行绑定提交时的页面，翻页不影响结果归属）`;
    return;
  }
  if (run && (run.status === 'succeeded' || run.status === 'failed')) {
    badge.hidden = false;
    badge.className = `wb-run-badge wb-run-${run.status}`;
    if (run.status === 'succeeded') {
      if (run.savedExperiment) {
        badge.textContent = '已保存';
        badge.className = 'wb-run-badge wb-run-succeeded';
        title.textContent = `已保存实验：${run.savedExperiment.label}`;
        savedNote.textContent = `标签「${run.savedExperiment.label}」已写入 tmp/experiments；修改参数重新运行会产生新的未保存实验。`;
        savedNote.hidden = false;
      } else {
        badge.textContent = '成功';
        title.textContent = `第 ${run.page} 页解析成功`;
        unsavedBadge.hidden = false;
        saveArea.hidden = false;
        const labelInput = $('#wb-save-label');
        if (!labelInput.value) {
          labelInput.value = defaultSaveLabel(run.page);
        }
      }
      meta.textContent = `耗时 ${run.durationMs} ms · 结果已归属第 ${run.page} 页 · ${run.runId}`;
      meta.hidden = false;
      renderEffectiveParams(run.result ?? run);
    } else {
      badge.textContent = '失败';
      title.textContent = `第 ${run.page} 页解析失败`;
      error.textContent = `失败原因：${run.error ?? '原因未知'}`;
      error.hidden = false;
      meta.textContent = `耗时 ${run.durationMs} ms · 可调整后再次运行 · ${run.runId}`;
      meta.hidden = false;
    }
    return;
  }
  if (state.activeExperiment) {
    const exp = state.activeExperiment;
    badge.hidden = false;
    badge.className = 'wb-run-badge wb-run-succeeded';
    badge.textContent = '已保存';
    title.textContent = `已打开实验：${exp.label}`;
    meta.textContent = `第 ${exp.page} 页 · 已保存快照（参数/结果/原页已恢复）${state.snapshotMode ? ' · 原页展示使用当页单页副本' : ''}`;
    meta.hidden = false;
    renderEffectiveParams(exp);
    return;
  }
  badge.hidden = true;
  badge.className = 'wb-run-badge';
  title.textContent = '尚未运行';
}

/** 保存标签默认名：页码与时间（可自定义覆盖）。 */
function defaultSaveLabel(page) {
  const time = new Date().toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `第${page}页 ${time}`;
}

/** 生效参数展示：与默认值的差异摘要 + 完整生效配置 JSON（#31 验收 4）。 */
function renderEffectiveParams(resultLike) {
  const effective = $('#wb-effective');
  const summary = $('#wb-effective-summary');
  const json = $('#wb-effective-json');
  const config = resultLike?.config;
  if (!config) return;
  const diffs = state.configPanel?.diffFromDefaults(config) ?? [];
  summary.textContent = diffs.length
    ? `与默认值差异 ${diffs.length} 项：${diffs.join('；')}`
    : '与默认值一致（未修改任何配置项）。';
  json.textContent = JSON.stringify(config, null, 2);
  effective.hidden = false;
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
    busy || !state.doc || state.serviceConfigured === false || !state.viewer?.pdf || state.snapshotMode;
  button.textContent = busy ? '运行中…' : '运行当前页';
  button.title = state.snapshotMode
    ? '正在展示快照原页副本；返回浏览原文档后才能运行'
    : '解析当前浏览页（一次只运行一个实验）';
}

function renderSelectionDetail() {
  const result = currentInspectionResult();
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

/** 渲染右侧检查面板 + 左侧覆盖层（当前检查结果 × 当前层级）。 */
function renderInspection() {
  const result = currentInspectionResult();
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
 * 归属页；当前浏览页匹配时才立即渲染。运行完成 = 新的未保存实验（#31：已保存
 * 快照固定，修改参数并运行产生新的未保存实验）。 */
async function loadRunResult(run) {
  try {
    const { run: result } = await fetchWorkbenchRunResult(run.runId);
    run.result = result;
    state.results.set(result.page, result);
    state.activeExperiment = null; // 运行产出新的未保存实验
    state.savedForRunId = null;
  } catch (err) {
    showStatus(`获取运行结果失败：${err.message}`);
  }
  renderRunCard();
  renderInspection();
  updateRunButton();
}

async function startRun() {
  if (!state.doc || !state.viewer?.pdf) return;
  if (state.run?.status === 'running') return; // 一次只运行一个实验
  if (state.snapshotMode) return; // 快照副本展示时不提交运行（返回原文档后再运行）
  // 绑定提交时的页面身份：以点击运行那一刻的浏览页为准；配置取当前面板状态，
  // 服务端校验并补齐默认值得到实际生效配置（运行期间编辑只影响下一次运行）。
  const page = state.viewer.page;
  const config = state.configPanel?.getConfig() ?? undefined;
  try {
    const { run } = await requestWorkbenchRun(state.doc.id, page, config);
    state.run = {
      ...run,
      status: run.status ?? 'running',
      startedAtMs: Date.now(),
    };
    state.pollDeadline = Date.now() + POLL_MAX_MS;
    showStatus('');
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
    if (err.status === 400) {
      // 非法配置（服务端目录校验）：明确提示（服务端为最终校验）。
      showStatus(`配置校验失败：${err.message}${err.details ? ` · ${err.details.map((d) => d.message).join('；')}` : ''}`);
      return;
    }
    showStatus(`发起运行失败：${err.message}`);
  }
}

/* ---------------- 实验快照（#31）：保存 / 打开 / 恢复 ---------------- */

/** 服务端快照 → 检查面板可直接消费的形状（blocks/textUnits 提到顶层）。 */
function normalizeExperiment(exp) {
  return {
    experimentId: exp.experimentId,
    label: exp.label,
    createdAt: exp.createdAt,
    page: exp.page,
    document: exp.document,
    config: exp.config,
    durationMs: exp.durationMs,
    pageContentSha256: exp.pageContentSha256,
    parseId: exp.result?.parseId ?? null,
    errors: exp.result?.errors ?? [],
    blocks: exp.result?.blocks ?? [],
    textUnits: exp.result?.textUnits ?? [],
  };
}

/** 保存当前未保存结果：写入项目 tmp（不可变快照 + 当页单页副本）。 */
async function saveCurrentRun() {
  const run = state.run;
  if (!run || run.status !== 'succeeded' || !run.result) return;
  if (state.savedForRunId === run.runId) return;
  const label = $('#wb-save-label').value.trim();
  const button = $('#wb-save');
  button.disabled = true;
  try {
    const { experiment, reused } = await saveWorkbenchExperiment(run.runId, label || undefined);
    state.savedForRunId = run.runId;
    run.savedExperiment = experiment;
    state.activeExperiment = normalizeExperiment(experiment);
    await refreshExperiments();
    state.experimentsPanel?.setActive(experiment.experimentId);
    showStatus(reused ? '该运行已保存过，已返回既有快照。' : '');
    renderRunCard();
    renderInspection();
  } catch (err) {
    showStatus(`保存实验失败：${err.message}`);
  } finally {
    button.disabled = false;
  }
}

async function refreshExperiments() {
  try {
    const { experiments } = await fetchWorkbenchExperiments();
    state.experimentsPanel?.setExperiments(experiments);
  } catch {
    /* 列表拉取失败不阻断主流程（保存/运行仍可用） */
  }
}

/** 快照模式下禁用翻页导航（副本只有当页 1 页）。 */
function setSnapshotNav() {
  const disabled = state.snapshotMode;
  $('#wb-page-prev').disabled = disabled;
  $('#wb-page-next').disabled = disabled;
  $('#wb-page-input').disabled = disabled;
}

/** 打开已保存实验：恢复参数（控件+JSON）、结果（bbox 检查）与原页展示。 */
async function openExperiment(experimentId) {
  try {
    const { experiment: exp } = await fetchWorkbenchExperiment(experimentId);
    const normalized = normalizeExperiment(exp);
    state.activeExperiment = normalized;
    state.run = null;
    state.savedForRunId = null;
    state.configPanel?.setValues(normalized.config ?? {});

    if (state.doc && state.doc.id === normalized.document?.id && state.viewer?.pdf) {
      // 原文档仍在会话中：直接跳到原页恢复展示（不换 PDF）。
      state.snapshotMode = false;
      state.livePage = normalized.page;
      if (state.viewer.page !== normalized.page) {
        await state.viewer.goTo(normalized.page, state.viewer.zoom).catch(() => {});
        $('#wb-page-input').value = String(normalized.page);
      }
    } else {
      // 原文档不在会话中（刷新/重启后）：用当页单页副本恢复原页展示。
      state.snapshotMode = true;
      if (!state.viewer) {
        state.viewer = new PdfViewer({
          canvas: $('#wb-pdf-canvas'),
          container: $('#wb-viewer'),
        });
      }
      await state.viewer.open(workbenchExperimentPageCopyUrl(normalized.experimentId), { page: 1, zoom: 1 });
      await state.viewer.fitWidth();
      $('#wb-page-total').textContent = '1';
      $('#wb-page-input').value = String(normalized.page);
    }
    state.experimentsPanel?.setActive(normalized.experimentId);
    renderDocHeader();
    renderRunCard();
    renderInspection();
  } catch (err) {
    showStatus(`打开实验失败：${err.message}`);
  }
}

/** 退出快照模式：回到会话中的原文档继续浏览/运行。 */
async function exitSnapshotMode() {
  if (!state.doc || !state.viewer?.pdf) return;
  state.snapshotMode = false;
  const target = Math.min(Math.max(1, state.livePage), state.doc.pageCount);
  try {
    await state.viewer.open(workbenchFileUrl(state.doc.id), { page: target, zoom: 1 });
    await state.viewer.fitWidth();
    $('#wb-page-total').textContent = String(state.doc.pageCount);
    $('#wb-page-input').max = String(state.doc.pageCount);
    $('#wb-page-input').value = String(target);
  } catch (err) {
    showStatus(`恢复原文档失败：${err.message}`);
  }
  renderDocHeader();
  renderRunCard();
  renderInspection();
  updateRunButton();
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
  state.activeExperiment = null;
  state.snapshotMode = false;
  state.savedForRunId = null;
  $('#wb-save-label').value = '';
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
    renderRunCard();
    renderInspection();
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

$('#wb-save').addEventListener('click', () => {
  saveCurrentRun().catch((err) => console.warn('保存实验失败', err));
});

$('#wb-back-to-doc').addEventListener('click', () => {
  exitSnapshotMode().catch((err) => console.warn('返回原文档失败', err));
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
  // 配置面板 + 实验快照面板（Issue #31）。
  state.configPanel = new WorkbenchConfigPanel({
    mount: $('#wb-config-mount'),
    onChange: () => updateRunButton(),
  });
  state.experimentsPanel = new WorkbenchExperimentPanel({
    mount: $('#wb-experiments-mount'),
    onOpen: (experimentId) => openExperiment(experimentId).catch((err) => console.warn('打开实验失败', err)),
  });
  renderInspection();
  renderRunCard();
  // 配置目录与已保存实验列表（刷新/重启后恢复入口）。
  try {
    const config = await fetchWorkbenchConfig();
    state.configPanel.setCatalog(config);
    if (config?.service?.configured) state.serviceConfigured = config.service.reachable;
  } catch {
    state.configPanel.setCatalog({ service: { configured: false, reachable: false }, catalog: null, resources: null });
    state.serviceConfigured = false;
  }
  try {
    const service = await fetchParseService();
    if (state.serviceConfigured === null) state.serviceConfigured = Boolean(service.configured);
  } catch {
    if (state.serviceConfigured === null) state.serviceConfigured = false;
  }
  renderRunCard();
  await refreshExperiments();
}

init();
