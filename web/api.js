const STORAGE_KEY = 'readeva.serviceUrl';

/** 返回服务基地址；未配置时为空字符串（同源）。 */
export function getServiceBase() {
  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (stored && stored.trim()) return stored.trim().replace(/\/+$/, '');
  return '';
}

export function setServiceBase(value) {
  const trimmed = (value ?? '').trim().replace(/\/+$/, '');
  if (trimmed) window.localStorage.setItem(STORAGE_KEY, trimmed);
  else window.localStorage.removeItem(STORAGE_KEY);
}

async function request(path, options = {}) {
  const response = await fetch(`${getServiceBase()}${path}`, options);
  if (!response.ok) {
    let detail = `${response.status}`;
    let data = null;
    try {
      const body = await response.json();
      data = body;
      if (body?.error) detail = body.error;
    } catch {
      /* 非 JSON 响应时使用状态码 */
    }
    const err = new Error(`请求失败（${detail}）`);
    // 保留状态码与响应体供调用方分支处理（如查词：404 未收录 / 503 未配置且携带
    // dictionaryError 词典故障说明）。
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return response.json();
}

export const fetchDocuments = () => request('/api/documents');

export const fetchDocument = (id) => request(`/api/documents/${id}`);

/**
 * 删除书库文档（Issue #11）：服务端标记先行有序删除书库 PDF 副本、解析、
 * 译文、阅读位置与文档元数据（导入源文件不在书库内，不受影响）。
 * 确认交互由调用方实现：取消时不调用本函数（零请求、零写入）。
 */
export const deleteDocument = (id) => request(`/api/documents/${id}`, { method: 'DELETE' });

export const fetchProgress = (id) => request(`/api/documents/${id}/progress`);

export const saveProgress = (id, page, zoom) =>
  request(`/api/documents/${id}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page, zoom }),
  });

export function importPdf(file) {
  return request('/api/documents/import', {
    method: 'POST',
    headers: {
      'content-type': 'application/pdf',
      'x-filename': encodeURIComponent(file.name),
    },
    body: file,
  });
}

export const pdfFileUrl = (id) => `${getServiceBase()}/api/documents/${id}/file`;

export const pdfjsAssetUrl = (relative) => `${getServiceBase()}/vendor/pdfjs/${relative}`;

/* ---------------- 页解析（Issue #3） ---------------- */

export const fetchParseService = () => request('/api/parse/service');

export const fetchParseStatus = (id, page) => request(`/api/documents/${id}/pages/${page}/parse`);

export const fetchParseResult = (id, page) => request(`/api/documents/${id}/pages/${page}/parse/result`);

export const requestPageParse = (id, page) =>
  request(`/api/documents/${id}/pages/${page}/parse`, { method: 'POST' });

/**
 * 重新解析请求（Issue #9）：对指定页强制重新解析（含已完成页）。新结果成功后
 * 整体替换该页解析并清除旧绑定译文；失败保留原解析与译文（状态端点反馈）。
 */
export const requestPageReparse = (id, page) =>
  request(`/api/documents/${id}/pages/${page}/reparse`, { method: 'POST' });

/* ---------------- 按阅读位置调度（Issue #5） ---------------- */

/** 上报阅读位置：服务端按「当前页及后续页优先，其余降级」重排未开始任务。 */
export const updateReadingPosition = (id, page) =>
  request(`/api/documents/${id}/reading-position`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page }),
  });

/** 整本解析进度：逐页状态 + 整体计数 + 失败原因 + 批量操作进度（Issue #36）。 */
export const fetchParseProgress = (id) => request(`/api/documents/${id}/parse/progress`);

/**
 * 仅解析失败页（Issue #36）：严格选择运行失败且没有任何解析结果的页置顶重试；
 * page 为当前阅读页（失败页按当前页优先排序）。无失败页时 retriedPages 为空。
 */
export const retryFailedPages = (id, page) =>
  request(`/api/documents/${id}/parse/retry-failed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(page != null ? { page } : {}),
  });

/** 全部重新解析（Issue #36）：对当前打开的整份 PDF 逐页重新解析（当前页优先）。 */
export const reparseAllPages = (id, page) =>
  request(`/api/documents/${id}/parse/reparse-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(page != null ? { page } : {}),
  });

/* ---------------- 选词查词：ECDICT 离线词典（Issue #7） ---------------- */

/**
 * 词条查询：命中返回 { entry, license, dataSources }（归因信息来自构建产物
 * manifest，可能为 null）；未收录 404（含超长查询）；词典数据未准备 503。
 * 错误对象携带 status 属性供界面区分提示。
 */
export async function fetchDictionaryLookup(word) {
  const query = new URLSearchParams({ word });
  return request(`/api/dictionary/lookup?${query.toString()}`);
}

/* ---------------- 选择查询：查词回退与选文预览（Issue #55，临时查询不持久化） ---------------- */

/**
 * 整词查词（Issue #55）：词典命中直接返回词条（source:'dictionary'）；未收录/
 * 词典故障自动回退带所在句子上下文的 LLM 解释（source:'llm'，dictionaryError
 * 携带词典故障说明）；LLM 失败 502；未配置 503；解析已替换 409。临时查询，
 * 服务端不落盘。
 */
export function requestWordLookup(id, page, { word, context, parseId }) {
  return request(`/api/documents/${id}/pages/${page}/word-lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ word, context, parseId }),
  });
}

/**
 * 选文翻译预览（Issue #55）：拖选释放后的整体翻译（默认中文）。临时查询——
 * 不写入任何持久阅读产物；返回 { text, model, targetLanguage }。
 */
export function requestSelectionPreview(id, page, { parseId, text, targetLanguage }) {
  return request(`/api/documents/${id}/pages/${page}/selection-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parseId, text, targetLanguage }),
  });
}

/* ---------------- 选文与内容块翻译：MiniMax（Issue #8） ---------------- */

/** 翻译服务可用性：{ configured, model, defaultTargetLanguage }（不含地址/密钥）。 */
export const fetchTranslateService = () => request('/api/translate/service');

/** 当前页解析绑定的全部译文（重开恢复/复用的数据源）。 */
export const fetchPageTranslations = (id, page) => request(`/api/documents/${id}/pages/${page}/translations`);

/**
 * 翻译请求（用户主动触发）：source 为 { kind:'block', blockId } 或
 * { kind:'selection', text }；默认目标语言中文（服务端同默认）。命中既有译文时
 * 响应 reused:true；新翻译 201；解析已替换 409；翻译失败 502（不落盘）。
 */
export function requestTranslation(id, page, { parseId, source, targetLanguage }) {
  return request(`/api/documents/${id}/pages/${page}/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parseId, source, targetLanguage }),
  });
}

/** 删除译文（与 POST 同键）：成功 200 `{deleted:true}`；未知来源 404；parseId 不一致 409。 */
export function requestDeleteTranslation(id, page, { parseId, source, targetLanguage }) {
  return request(`/api/documents/${id}/pages/${page}/translations`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parseId, source, targetLanguage }),
  });
}

/* ---------------- 保存产物：显式保存查询结果（Issue #56，Issue #57 复用于选文译文） ---------------- */

/** 当前页解析绑定的全部保存产物（重开恢复的数据源）。 */
export const fetchPageWordNotes = (id, page) => request(`/api/documents/${id}/pages/${page}/word-notes`);

/**
 * 显式保存查询结果（Issue #56 单词释义；Issue #57 选文译文 kind='translation'）：仅成功
 * 结果可保存。201 新产物落盘；200 duplicated 命中已有产物（响应携带原块，客户端定位
 * 已有块、保持原插入位置）；400/404/409 同译文接口语义。产物身份由服务端按原文
 * （sourceText）与结果内容计算（位置/时间/查询类型不参与）。
 */
export function requestSaveWordNote(
  id,
  page,
  { parseId, sourceText, resultText, kind, model, targetLanguage, anchorUnitId, sourceRanges },
) {
  return request(`/api/documents/${id}/pages/${page}/word-notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      parseId,
      sourceText,
      resultText,
      kind,
      model,
      targetLanguage,
      anchorUnitId,
      sourceRanges,
    }),
  });
}

/** 删除保存产物（逐块删除）：成功 200 `{deleted:true, note}`；不存在 404；parseId 不一致 409。 */
export function requestDeleteWordNote(id, page, noteId, parseId) {
  const query = new URLSearchParams({ parseId });
  return request(`/api/documents/${id}/pages/${page}/word-notes/${noteId}?${query.toString()}`, {
    method: 'DELETE',
  });
}

/* ---------------- 个人词典：统一资产模型（Issue #85） ---------------- */

/** 个人词典服务信息：{ configured, model, source }（source 标注 mock 属性）。 */
export const fetchVocabularyService = () => request('/api/vocabulary/service');

/**
 * 两阶段词汇发现（Issue #85）：mode='lookup'（点击查词）|'selection'（拖选推荐）；
 * seed 为点击词/选文，context 为所在句子或选文。documentId/page/parseId 可选
 * （提供时必须针对当前页解析）。返回 { source, model, items }；503 未配置、
 * 502 LLM 故障/异常结构化返回；未命中不是错误（items 内标注）。
 */
export function requestVocabularyDiscover({ mode, seed, context, documentId, page, parseId }) {
  return request('/api/vocabulary/discover', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode, seed, context, documentId, page, parseId }),
  });
}

/**
 * 收录（Issue #85）：确认义项后写入学习资产。201 新建 / 200 复用（阅读记录按
 * 语境身份去重，重试幂等）。senseRef 引用必须真实存在（400 拒绝非法引用）。
 */
export function requestVocabularyCollect({
  operationId,
  recommendationId,
  senseRef,
  sentence,
  form,
  formStart,
  formEnd,
  reading,
  viaRecommended,
}) {
  return request('/api/vocabulary/collect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      operationId,
      recommendationId,
      senseRef,
      sentence,
      form,
      formStart,
      formEnd,
      reading,
      viaRecommended,
    }),
  });
}

/** 保留待匹配候选（Issue #85）：尚未找到词典依据的表达及语境。 */
export function requestKeepCandidate({ operationId, recommendationId, expression, sentence, form, reading }) {
  return request('/api/vocabulary/candidates', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId, recommendationId, expression, sentence, form, reading }),
  });
}

/** 候选绑定转正：取得词典依据并选定义项后绑定资产（阅读语境迁移）。 */
export function requestBindCandidate(id, { senseRef, viaRecommended }) {
  return request(`/api/vocabulary/candidates/${encodeURIComponent(id)}/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ senseRef, viaRecommended }),
  });
}

/** 记录实际展示的推荐。 */
export function recordVocabularyShown(items) {
  return request('/api/vocabulary/events/shown', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items }),
  });
}
/** 资产列表（q 搜索词条/释义/原句；按最近收录排序）。 */
export function fetchVocabularyAssets(q = '') {
  const query = q && q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
  return request(`/api/vocabulary/assets${query}`);
}

/** 资产详情（含逐条阅读记录的定位有效性与关联行为记录）。 */
export const fetchVocabularyAsset = (id) => request(`/api/vocabulary/assets/${encodeURIComponent(id)}`);

/** 删除收录项（不修改来源词典或原文旁的已保存成果）。 */
export const deleteVocabularyAsset = (id) =>
  request(`/api/vocabulary/assets/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** 候选列表（status = all | pending | bound）。 */
export function fetchVocabularyCandidates(status = 'all') {
  const query = status && status !== 'all' ? `?status=${encodeURIComponent(status)}` : '';
  return request(`/api/vocabulary/candidates${query}`);
}

/** 删除候选。 */
export const deleteVocabularyCandidate = (id) =>
  request(`/api/vocabulary/candidates/${encodeURIComponent(id)}`, { method: 'DELETE' });

/* ---------------- 成果包导出/导入（Issue #10） ---------------- */

/**
 * 导出成果包：返回 Blob（服务端 Content-Disposition 附件，浏览器另存为下载）。
 */
export async function exportBundle(id) {
  const response = await fetch(`${getServiceBase()}/api/documents/${id}/bundle`);
  if (!response.ok) {
    let detail = `${response.status}`;
    try {
      const body = await response.json();
      if (body?.error) detail = body.error;
    } catch {
      /* 非 JSON 响应时使用状态码 */
    }
    const err = new Error(`导出失败（${detail}）`);
    err.status = response.status;
    throw err;
  }
  return response.blob();
}

/**
 * 导入前校验（服务端零写入）：返回冲突页数（已有 vs 缺失）。
 * 400 成果包结构无效 / 409 与当前文档内容身份不匹配（错误对象携带 status）。
 * 成果包以原始字节流上传（content-type: application/json，服务端流式解析）。
 */
export function inspectBundle(id, file) {
  return request(`/api/documents/${id}/bundle/inspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: file,
  });
}

/** 应用导入：mode = 'overwrite'（覆盖已有页面）| 'missing'（仅导入缺失页面）。 */
export function importBundle(id, file, mode) {
  const query = new URLSearchParams({ mode });
  return request(`/api/documents/${id}/bundle/import?${query.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: file,
  });
}
