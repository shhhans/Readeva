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
    let body = null;
    try {
      body = await response.json();
      if (body?.error) detail = body.error;
    } catch {
      /* 非 JSON 响应时使用状态码 */
    }
    const err = new Error(`请求失败（${detail}）`);
    // 保留状态码供调用方分支处理（如查词：404 未收录 / 503 词典未准备）。
    err.status = response.status;
    // 结构化错误详情（如实验配置校验失败逐条原因）供调用方展示。
    if (body?.details) err.details = body.details;
    if (body?.code) err.code = body.code;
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

export const fetchParseStatus = (id, page) =>
  request(`/api/documents/${id}/pages/${page}/parse`);

export const fetchParseResult = (id, page) =>
  request(`/api/documents/${id}/pages/${page}/parse/result`);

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

/** 整本解析进度：逐页状态 + 整体计数 + 失败原因。 */
export const fetchParseProgress = (id) => request(`/api/documents/${id}/parse/progress`);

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

/* ---------------- 选文与内容块翻译：MiniMax（Issue #8） ---------------- */

/** 翻译服务可用性：{ configured, model, defaultTargetLanguage }（不含地址/密钥）。 */
export const fetchTranslateService = () => request('/api/translate/service');

/** 当前页解析绑定的全部译文（重开恢复/复用的数据源）。 */
export const fetchPageTranslations = (id, page) =>
  request(`/api/documents/${id}/pages/${page}/translations`);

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

/* ---------------- Docling 解析实验台（Issue #30，独立于阅读器） ---------------- */

/**
 * 上传本地 PDF 到实验台（独立 tmp 副本，不入书库）。
 * 返回 { document: { id, name, pageCount, sizeBytes, sha256 }, created }。
 */
export function uploadWorkbenchDocument(file) {
  return request('/api/workbench/documents', {
    method: 'POST',
    headers: {
      'content-type': 'application/pdf',
      'x-filename': encodeURIComponent(file.name),
    },
    body: file,
  });
}

/** 实验文件副本地址（PDF.js 渲染原页用）。 */
export const workbenchFileUrl = (id) => `${getServiceBase()}/api/workbench/documents/${id}/file`;

/**
 * 运行实验：只解析提交时指定的页（一次只运行一个实验；运行中 409）。
 * config 为可选配置快照（#29 扩展点）；未提供时服务端使用默认快照。
 */
export function requestWorkbenchRun(documentId, page, config) {
  return request('/api/workbench/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(config ? { documentId, page, config } : { documentId, page }),
  });
}

/** 运行状态（轻量，不含结果块）。 */
export const fetchWorkbenchRunStatus = (runId) => request(`/api/workbench/runs/${runId}`);

/** 运行结果（仅成功后可得；归属提交时的页与实际生效配置）。 */
export const fetchWorkbenchRunResult = (runId) => request(`/api/workbench/runs/${runId}/result`);

/**
 * 配置目录（Issue #31）：按运行服务实际 Docling 版本返回全部 PDF 管线配置
 * 字段（分组/默认值/可选模型与引擎分支）与依赖资源状态。
 * 服务未配置/不可达时 { service:{configured|reachable:false}, catalog:null }。
 */
export const fetchWorkbenchConfig = () => request('/api/workbench/config');

/**
 * 保存实验快照（Issue #31）：把一次成功运行持久写入项目 tmp。label 省略时
 * 服务端默认「页码与时间」；同一次运行重复保存幂等（reused:true）。
 */
export function saveWorkbenchExperiment(runId, label) {
  return request('/api/workbench/experiments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(label ? { runId, label } : { runId }),
  });
}

/** 已保存实验列表（轻量：不含结果块；含生效配置供参数差异比较）。 */
export const fetchWorkbenchExperiments = () => request('/api/workbench/experiments');

/** 已保存实验完整快照（含内容块与底层文字单元）。 */
export const fetchWorkbenchExperiment = (id) => request(`/api/workbench/experiments/${id}`);

/** 当页单页 PDF 副本地址（恢复该实验原页展示的数据源）。 */
export const workbenchExperimentPageCopyUrl = (id) =>
  `${getServiceBase()}/api/workbench/experiments/${id}/page-copy`;
