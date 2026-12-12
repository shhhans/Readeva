import {
  fetchDocuments,
  fetchDocument,
  fetchProgress,
  saveProgress,
  importPdf,
  deleteDocument,
  pdfFileUrl,
  getServiceBase,
  setServiceBase,
  updateReadingPosition,
  exportBundle,
  inspectBundle,
  importBundle,
} from './api.js';
import { PdfViewer } from './pdf-viewer.js';
import { ParsePanel } from './parse-panel.js';
import { PageLinkage } from './page-linkage.js';
import { WordSelection } from './word-selection.js';
import { SelectionQuery } from './selection-query.js';
import { WordNotes } from './word-notes.js';
import { Translator } from './translator.js';
import { VocabularyPage } from './vocabulary.js';
import { escapeSelector } from './dom-utils.js';

const state = {
  view: 'library',
  docId: null,
  viewer: null,
  saveTimer: 0,
  // 阅读器就绪信号：渲染就绪前的操作会等待后执行。
  ready: Promise.resolve(),
  parsePanel: null,
  // 成果包导入目标文档（书库行「导入成果包」点击时设置；Issue #10）。
  bundleImportDocId: null,
};

const $ = (selector) => document.querySelector(selector);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '–';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso) {
  if (!iso) return '–';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '–' : date.toLocaleString();
}

function showStatus(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

/* ---------------- 路由 ---------------- */

function switchView(name) {
  state.view = name;
  $('#view-library').hidden = name !== 'library';
  $('#view-reader').hidden = name !== 'reader';
  $('#view-vocabulary').hidden = name !== 'vocabulary';
}

function route() {
  const hash = window.location.hash || '#/';
  const match = hash.match(/^#\/read\/([0-9a-fA-F]{8,128})(?:\/(\d+))?(?:\?unit=([\w.-]+))?$/);
  if (match) {
    showReader(match[1], {
      page: match[2] ? Number(match[2]) : null,
      unit: match[3] ? decodeURIComponent(match[3]) : null,
    });
  } else if (/^#\/vocabulary\/?$/.test(hash)) {
    showVocabulary();
  } else {
    showLibrary();
  }
}

window.addEventListener('hashchange', route);

/* ---------------- 书库 ---------------- */

async function showLibrary() {
  teardownReader();
  switchView('library');
  await refreshLibrary();
}

async function refreshLibrary() {
  const rows = $('#library-tbody');
  const { documents } = await fetchDocuments();

  rows.innerHTML = '';
  $('#library-empty').hidden = documents.length > 0;
  $('#library-table').hidden = documents.length === 0;

  for (const doc of documents) {
    const tr = document.createElement('tr');

    const nameTd = document.createElement('td');
    const openLink = document.createElement('button');
    openLink.type = 'button';
    openLink.className = 'open-link';
    openLink.textContent = doc.name;
    openLink.addEventListener('click', () => {
      window.location.hash = `#/read/${doc.id}`;
    });
    nameTd.append(openLink);

    const pagesTd = document.createElement('td');
    pagesTd.textContent = String(doc.pageCount);

    const sizeTd = document.createElement('td');
    sizeTd.textContent = formatBytes(doc.sizeBytes);

    const identityTd = document.createElement('td');
    identityTd.className = 'mono identity';
    identityTd.title = doc.sha256;
    identityTd.textContent = `${doc.sha256.slice(0, 8)}…`;

    const lastReadTd = document.createElement('td');
    lastReadTd.className = 'last-read';
    lastReadTd.textContent = doc.lastReadPage
      ? `第 ${doc.lastReadPage} 页（${formatDateTime(doc.lastReadAt)}）`
      : '–';

    const actionTd = document.createElement('td');
    actionTd.className = 'doc-actions';
    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.textContent = '打开';
    openButton.addEventListener('click', () => {
      window.location.hash = `#/read/${doc.id}`;
    });
    // 成果包文档级入口（Issue #10，方案 2）：导出直接下载；导入经文件选择 →
    // 服务端校验 → 冲突对话框三选择。
    const bundleExportButton = document.createElement('button');
    bundleExportButton.type = 'button';
    bundleExportButton.textContent = '导出成果包';
    bundleExportButton.dataset.bundleExport = '';
    bundleExportButton.dataset.docId = doc.id;
    bundleExportButton.title = '导出解析、绑定译文、相关资源与阅读位置（不含 PDF）';
    bundleExportButton.addEventListener('click', () => {
      handleBundleExport(doc).catch((err) => console.warn('导出成果包失败', err));
    });
    const bundleImportButton = document.createElement('button');
    bundleImportButton.type = 'button';
    bundleImportButton.textContent = '导入成果包';
    bundleImportButton.dataset.bundleImport = '';
    bundleImportButton.dataset.docId = doc.id;
    bundleImportButton.title = '导入成果包：校验内容身份与结构后选择覆盖已有页面 / 仅导入缺失页面 / 取消';
    bundleImportButton.addEventListener('click', () => {
      state.bundleImportDocId = doc.id;
      $('#bundle-import-input').click();
    });
    // 删除文档（Issue #11）：删除前要求确认（对话框），取消零操作；确认后调
    // 服务端删除接口（标记先行有序删除副本/解析/译文/阅读位置，源文件不受影响）。
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.textContent = '删除';
    deleteButton.dataset.docDelete = '';
    deleteButton.dataset.docId = doc.id;
    deleteButton.title = '删除书库文档：确认后删除书库副本、解析、译文与阅读位置（源文件不受影响）';
    deleteButton.addEventListener('click', () => {
      openDeleteDialog(doc);
    });
    actionTd.append(openButton, bundleExportButton, bundleImportButton, deleteButton);

    tr.append(nameTd, pagesTd, sizeTd, identityTd, lastReadTd, actionTd);
    rows.append(tr);
  }
}

async function handleImport(files) {
  const status = $('#import-status');
  if (!files.length) return;
  let added = 0;
  let existing = 0;
  const failed = [];
  showStatus(status, `导入中…（0/${files.length}）`);
  for (let i = 0; i < files.length; i += 1) {
    showStatus(status, `导入中…（${i}/${files.length}）`);
    try {
      const { created } = await importPdf(files[i]);
      if (created) added += 1;
      else existing += 1;
    } catch (err) {
      failed.push(`${files[i].name}: ${err.message}`);
    }
  }
  const parts = [`导入完成：新增 ${added}，相同内容已存在 ${existing}`];
  if (failed.length) parts.push(`失败 ${failed.length}：${failed.join('；')}`);
  showStatus(status, parts.join('。'));
  await refreshLibrary();
}

$('#import-input').addEventListener('change', (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  handleImport(files);
});

/* ---------------- 成果包导出/导入（Issue #10） ---------------- */

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // 延迟回收：立即 revoke 可能取消尚未开始的下载。
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function sanitizeFilename(name) {
  return (name ?? '').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120) || 'readeva';
}

async function handleBundleExport(doc) {
  if (!doc?.id) return;
  const status = $('#bundle-status');
  const button = document.querySelector(
    `button[data-bundle-export][data-doc-id="${escapeSelector(doc.id)}"]`,
  );
  try {
    if (button) button.disabled = true;
    showStatus(status, `正在导出「${doc.name}」的成果包…`);
    const blob = await exportBundle(doc.id);
    const bundle = JSON.parse(await blob.text());
    const translations = (bundle.pages ?? []).reduce(
      (count, page) => count + (page.translations?.length ?? 0),
      0,
    );
    downloadBlob(blob, `${sanitizeFilename(bundle.document?.name)}.readeva.json`);
    showStatus(
      status,
      `成果包已导出：${bundle.pages?.length ?? 0} 页解析、${translations} 条译文、阅读位置第 ${bundle.readingPosition?.page ?? 1} 页（不含 PDF）。`,
    );
  } catch (err) {
    showStatus(status, `导出失败：${err.message}`);
  } finally {
    if (button) button.disabled = false;
  }
}

const bundleDialog = $('#bundle-dialog');
let pendingBundleFile = null;

function openBundleDialog({ message = null, conflictSummary = null } = {}) {
  const messageEl = $('#bundle-dialog-message');
  if (message) {
    messageEl.textContent = message;
    messageEl.hidden = false;
  } else {
    messageEl.hidden = true;
  }
  const conflict = conflictSummary !== null;
  $('#bundle-conflict-view').hidden = !conflict;
  $('#bundle-error-actions').hidden = conflict;
  if (conflict) $('#bundle-conflict-summary').textContent = conflictSummary;
  bundleDialog.showModal();
}

async function handleBundleFile(file) {
  const status = $('#bundle-status');
  const targetDocId = state.bundleImportDocId;
  if (!file || !targetDocId) return;
  showStatus(status, '正在校验成果包…');
  let preview;
  try {
    preview = await inspectBundle(targetDocId, file);
  } catch (err) {
    showStatus(status, '');
    openBundleDialog({
      message:
        err.status === 409 ? `导入已取消：${err.message}` : `导入已取消：成果包格式无效——${err.message}`,
    });
    return;
  }
  pendingBundleFile = file;
  showStatus(status, '');
  const { conflicts, bundle } = preview;
  const bundleName = bundle.documentName ? `（${bundle.documentName}）` : '';
  openBundleDialog({
    conflictSummary:
      `成果包${bundleName}与目标文档内容身份匹配，包内 ${bundle.pageCount} 页解析成果。` +
      `冲突（已有解析成果）页数：${conflicts.conflictPages.length}；缺失页数：${conflicts.missingPages.length}。`,
  });
}

async function applyBundleImport(mode) {
  const file = pendingBundleFile;
  const targetDocId = state.bundleImportDocId;
  pendingBundleFile = null;
  state.bundleImportDocId = null;
  const status = $('#bundle-status');
  if (!file || !targetDocId) return;
  showStatus(status, '正在导入成果包…');
  try {
    const result = await importBundle(targetDocId, file, mode);
    if (!result.writtenPages.length) {
      showStatus(status, '没有需要导入的页面，未做任何修改。');
      return;
    }
    const restored = result.readingPosition ? `，阅读位置已恢复（第 ${result.readingPosition.page} 页）` : '';
    showStatus(
      status,
      `导入完成：写入 ${result.writtenPages.length} 页（覆盖已有 ${result.replacedPages.length}、补缺 ${result.addedPages.length}），` +
        `译文 ${result.translationsWritten} 条${restored}。`,
    );
    // 书库刷新：阅读位置恢复后「上次阅读」列同步（成果重开后直接取回）。
    await refreshLibrary();
  } catch (err) {
    showStatus(status, `导入失败：${err.message}`);
  }
}

bundleDialog.addEventListener('close', () => {
  const choice = bundleDialog.returnValue;
  if ((choice === 'overwrite' || choice === 'missing') && pendingBundleFile) {
    applyBundleImport(choice);
  } else {
    // 取消/关闭：未发送任何导入请求，本地零写入。
    pendingBundleFile = null;
    state.bundleImportDocId = null;
  }
});

$('#bundle-import-input').addEventListener('change', (event) => {
  const file = event.target.files[0] ?? null;
  event.target.value = '';
  handleBundleFile(file).catch((err) => {
    console.warn('校验成果包失败', err);
    showStatus($('#bundle-status'), `校验失败：${err.message}`);
  });
});

/* 删除文档（Issue #11）：删除前要求确认——取消零操作（不发请求、零写入），
   确认后调服务端删除接口并刷新书库。 */
const deleteDialog = $('#delete-dialog');
let pendingDeleteDoc = null;

function openDeleteDialog(doc) {
  pendingDeleteDoc = doc;
  $('#delete-doc-summary').textContent =
    `确定删除「${doc.name}」吗？将删除书库 PDF 副本及其解析结果、译文与阅读位置；` +
    `你最初导入的源文件不受影响。此操作不可撤销。`;
  deleteDialog.showModal();
}

deleteDialog.addEventListener('close', () => {
  const doc = pendingDeleteDoc;
  pendingDeleteDoc = null;
  // 取消/关闭：未发送任何删除请求，文档与成果保持原样。
  if (deleteDialog.returnValue !== 'confirm' || !doc?.id) return;
  handleDocumentDelete(doc);
});

async function handleDocumentDelete(doc) {
  const status = $('#import-status');
  try {
    showStatus(status, `正在删除「${doc.name}」…`);
    await deleteDocument(doc.id);
    showStatus(status, `已删除「${doc.name}」：书库副本、解析结果、译文与阅读位置已移除（源文件不受影响）。`);
  } catch (err) {
    showStatus(status, `删除失败：${err.message}`);
    return;
  }
  await refreshLibrary();
}

/* 服务设置 */
const settingsDialog = $('#settings-dialog');
$('#settings-button').addEventListener('click', () => {
  $('#service-url-input').value = getServiceBase();
  settingsDialog.showModal();
});
$('#settings-save').addEventListener('click', (event) => {
  event.preventDefault();
  setServiceBase($('#service-url-input').value);
  settingsDialog.close('save');
  refreshLibrary().catch(() => {});
});

/* ---------------- 阅读 ---------------- */

function teardownReader() {
  // 应用内导航（返回书库/切换文档）不触发 pagehide：在清掉去抖定时器与
  // 销毁 viewer 之前先立即落盘，避免 400ms 窗口内的位置变更丢失（审查 B1）。
  if (state.docId && state.viewer?.pdf) {
    persistProgressNow();
  }
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  state.docId = null;
  state.ready = Promise.resolve();
  clearInterval(state.anchorLocateTimer);
  state.anchorLocateTimer = 0;
  if (state.viewer) {
    state.viewer.destroy();
    state.viewer = null;
  }
  if (state.parsePanel) state.parsePanel.reset();
  if (state.wordSelection) state.wordSelection.reset();
  if (state.selectionQuery) state.selectionQuery.reset();
  if (state.wordNotes) state.wordNotes.reset();
  if (state.translator) state.translator.reset();
  // 清除渲染完成标记，避免残留值干扰下次打开时的就绪判定。
  delete $('#viewer').dataset.page;
  delete $('#viewer').dataset.zoom;
}

function updateReaderUi({ page, zoom }) {
  $('#page-input').value = String(page);
  $('#page-input').max = String(state.viewer?.pageCount ?? page);
  $('#zoom-level').textContent = `${Math.round(zoom * 100)}%`;
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  // 阅读位置变化后立即持久化（短暂去抖合并连续操作）。
  state.saveTimer = setTimeout(persistProgressNow, 400);
}

async function persistProgressNow(useKeepalive = false) {
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  if (!state.docId || !state.viewer?.pdf) return;
  const { page, zoom } = state.viewer;
  try {
    await saveProgress(state.docId, page, zoom);
  } catch (err) {
    if (!useKeepalive) console.warn('保存阅读位置失败', err);
  }
}

window.addEventListener('pagehide', () => {
  // 页面关闭/刷新时尽力保存一次（keepalive 请求在页面卸载后仍会送达）。
  if (state.view === 'reader' && state.docId && state.viewer) {
    const { page, zoom } = state.viewer;
    fetch(`${getServiceBase()}/api/documents/${state.docId}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page, zoom }),
      keepalive: true,
    }).catch(() => {});
  }
});

async function showReader(docId, { page = null, unit = null } = {}) {
  teardownReader();
  switchView('reader');
  showStatus($('#reader-error'), '');
  state.docId = docId;

  try {
    const { document: doc } = await fetchDocument(docId);
    $('#reader-title').textContent = doc.name;
    $('#reader-identity').textContent = `身份 ${doc.sha256.slice(0, 12)}…`;
    $('#page-total').textContent = String(doc.pageCount);

    const { progress } = await fetchProgress(docId);
    // 返回原文（个人词典阅读记录定位）：带页码锚点打开时直接归位该页。
    const targetPage = Number.isInteger(page) && page >= 1 && page <= doc.pageCount ? page : progress.page;
    // 上报阅读位置：服务端按「当前页及后续页优先，其余降级」调度整本解析（Issue #5）。
    updateReadingPosition(docId, targetPage).catch(() => {});

    const viewer = new PdfViewer({ canvas: $('#pdf-canvas'), container: $('#viewer') });
    state.viewer = viewer;

    state.ready = viewer.open(pdfFileUrl(docId), { page: targetPage, zoom: progress.zoom });
    const { page: openedPage, zoom } = await state.ready;
    updateReaderUi({ page: openedPage, zoom });
    // 原页已渲染，右侧解析面板独立异步加载，不阻塞阅读。
    // 个人词典「返回原文」锚点：内容渲染后定位（锚点不在当前解析中则不误跳）。
    startAnchorLocate(unit);
    state.parsePanel.showPage(docId, openedPage);
  } catch (err) {
    showStatus($('#reader-error'), `无法打开文档：${err.message}`);
  }
}

async function showVocabulary() {
  teardownReader();
  switchView('vocabulary');
  state.vocabulary.reset();
  await state.vocabulary.show().catch((err) => {
    showStatus($('#vocab-status'), `加载个人词典失败：${err?.message ?? '未知错误'}`, { error: true });
  });
}

async function applyViewerAction(action) {
  if (!state.docId) return;
  try {
    await state.ready;
  } catch {
    return; // 打开失败时忽略操作
  }
  if (!state.viewer?.pdf || state.view !== 'reader') return;
  const previousPage = state.viewer.page;
  const result = await action();
  updateReaderUi(result);
  scheduleSave();
  // 翻页后右侧面板跟随当前页；缩放不改页码，不重新加载解析。
  if (result.page !== previousPage) {
    state.parsePanel.showPage(state.docId, result.page);
    // 阅读位置变化 → 服务端重排未开始任务优先级（Issue #5）。
    updateReadingPosition(state.docId, result.page).catch(() => {});
  }
}

$('#back-button').addEventListener('click', () => {
  window.location.hash = '#/';
});

$('#page-prev').addEventListener('click', () => applyViewerAction(() => state.viewer.prevPage()));
$('#page-next').addEventListener('click', () => applyViewerAction(() => state.viewer.nextPage()));
$('#zoom-in').addEventListener('click', () => applyViewerAction(() => state.viewer.zoomIn()));
$('#zoom-out').addEventListener('click', () => applyViewerAction(() => state.viewer.zoomOut()));
$('#zoom-fit').addEventListener('click', () => applyViewerAction(() => state.viewer.fitWidth()));

function jumpToInputPage() {
  const input = $('#page-input');
  const value = Math.floor(Number(input.value));
  if (!Number.isFinite(value)) return;
  applyViewerAction(() => state.viewer.goTo(value, state.viewer.zoom));
}

$('#page-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') jumpToInputPage();
});
$('#page-input').addEventListener('change', jumpToInputPage);

document.addEventListener('keydown', (event) => {
  if (state.view !== 'reader') return;
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.prevPage());
  } else if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.nextPage());
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.zoomIn());
  } else if (event.key === '-') {
    event.preventDefault();
    applyViewerAction(() => state.viewer.zoomOut());
  }
});

// 右侧解析面板：展示当前页解析状态与结构化内容。
state.parsePanel = new ParsePanel({ root: $('#parse-panel') });

// 整词选择（Issue #55）：右侧解析原文的暖砂整词交互——悬浮预览、单击选中、
// 拖选预览与释放提交（选区事件由查询浮层消费）。
state.wordSelection = new WordSelection({ panel: $('#parse-panel'), content: $('#parse-content') });
state.wordSelection.attach();

// 查询浮层（Issue #55）：查词与选文翻译共用的临时结果浮层——会话缓存、迟到响应
// 隔离与失败重试；查词与预览均不产生持久阅读产物。成功查词结果可显式保存为持久
// 产物（Issue #56：仅成功结果可保存，保存失败可重试）。
state.selectionQuery = new SelectionQuery({
  panel: $('#parse-panel'),
  content: $('#parse-content'),
  popover: $('#query-popover'),
});
state.selectionQuery.attach();

// 保存产物（Issue #56）：显式保存的单词释义块，位于来源文字单元下方；重开恢复、
// 逐块删除、重复保存定位已有块（与解析面板/查询浮层经 DOM CustomEvent 零耦合）。
state.wordNotes = new WordNotes({
  panel: $('#parse-panel'),
  content: $('#parse-content'),
  blocks: $('#parse-blocks'),
});
state.wordNotes.attach();

// 个人词典视图（Issue #85）：收录资产与待匹配候选集合（书库/阅读视图均有入口）。
state.vocabulary = new VocabularyPage();
state.vocabulary.attach();

// 「返回原文」锚点定位（Issue #85）：解析内容渲染后定位到记录的锚点单元。
// 锚点仅在当前解析中真实存在时才滚动定位（可靠确认才定位）；不在（重解析替换/
// 失效）时不误跳，短窗口内持续等待（内容可能异步渲染/重渲染），超时放弃。
function startAnchorLocate(unit) {
  if (!unit) return;
  clearInterval(state.anchorLocateTimer);
  const deadline = Date.now() + 8000;
  let scrolled = false;
  state.anchorLocateTimer = setInterval(() => {
    if (state.view !== 'reader' || Date.now() > deadline) {
      clearInterval(state.anchorLocateTimer);
      state.anchorLocateTimer = 0;
      return;
    }
    const sel = escapeSelector(unit);
    const anchorEl = document.querySelector(
      `#parse-content [data-text-unit-id="${sel}"], #parse-content [data-block-id="${sel}"]`,
    );
    if (!anchorEl) return; // 锚点不在当前解析中：不误跳到其他文字。
    if (!scrolled) {
      scrolled = true;
      const content = $('#parse-content');
      const contentRect = content.getBoundingClientRect();
      const rect = anchorEl.getBoundingClientRect();
      content.scrollTop += rect.top - contentRect.top - (contentRect.height - rect.height) / 2;
    }
    anchorEl.classList.add('anchor-flash');
  }, 400);
}

$('#library-vocabulary-button').addEventListener('click', () => {
  window.location.hash = '#/vocabulary';
});
$('#reader-vocabulary-button').addEventListener('click', () => {
  window.location.hash = '#/vocabulary';
});

// 选文与内容块翻译（Issue #8）：内容块/区域翻译入口与已保存译文取回恢复；
// 请求中/失败状态可见。选文临时查询由查询浮层负责（Issue #55）。
state.translator = new Translator({
  panel: $('#parse-panel'),
  content: $('#parse-content'),
  blocks: $('#parse-blocks'),
});
state.translator.attach();

// 原页与内容块双向联动（Issue #4）：覆盖层、双向高亮与主动定位。
const linkage = new PageLinkage({
  viewer: $('#viewer'),
  canvas: $('#pdf-canvas'),
  overlay: $('#page-overlay'),
  panel: $('#parse-panel'),
  content: $('#parse-content'),
  toast: $('#locate-toast'),
});
linkage.attach();

route();
