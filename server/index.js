import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Library, InvalidPdfError } from './library.js';
import { DoclingAdapter } from './docling.js';
import { ParseStore } from './parse-store.js';
import { ParseTaskManager, buildParseProgress } from './page-tasks.js';
import {
  DictionaryStore,
  DictionaryNotPreparedError,
  normalizeLookupKey,
  MAX_LOOKUP_LENGTH,
} from './dictionary.js';
import {
  MiniMaxTranslator,
  MinimaxServiceError,
  MINIMAX_MODEL,
  DEFAULT_MINIMAX_BASE_URL,
  MINIMAX_API_KEY_ENV,
} from './minimax.js';
import {
  TranslationStore,
  DEFAULT_TARGET_LANGUAGE,
  MAX_TRANSLATION_SOURCE_LENGTH,
  normalizeSelectionText,
  selectionSourceKey,
  blockSourceKey,
  regionSourceKey,
  translationId,
} from './translations.js';
import {
  WordNoteStore,
  noteIdentity,
  validateWordNoteSourceRanges,
  WORD_NOTE_KINDS,
  WORD_NOTE_ID_PART_PATTERN,
  WORD_NOTE_ID_PATTERN,
  MAX_WORD_NOTE_TEXT_LENGTH,
} from './word-notes.js';
import {
  VocabularyStore,
  MockDictionary,
  assetIdentity,
  readingLocation,
  MAX_VOCAB_SENTENCE_LENGTH,
  MAX_VOCAB_EXPRESSION_LENGTH,
  MAX_VOCAB_FORM_LENGTH,
  MAX_VOCAB_EVENTS,
} from './vocabulary.js';
import { buildBundle, inspectBundle, applyBundleImport, BundleError } from './bundle.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const APP_VERSION = '0.1.0';

function parseArg(argv, flag) {
  const index = argv.indexOf(flag);
  if (index >= 0 && argv[index + 1]) return argv[index + 1];
  return undefined;
}

const dataDirOption =
  parseArg(process.argv, '--data-dir') ?? process.env.READEVA_DATA_DIR ?? path.join(repoRoot, 'data');

const config = {
  host: parseArg(process.argv, '--host') ?? process.env.READEVA_HOST ?? '127.0.0.1',
  port: Number(parseArg(process.argv, '--port') ?? process.env.READEVA_PORT ?? 8787),
  dataDir: dataDirOption,
  // Docling 解析服务地址（服务端配置，客户端不接触解析服务地址与密钥）。
  doclingUrl: parseArg(process.argv, '--docling-url') ?? process.env.READEVA_DOCLING_URL ?? '',
  doclingPollIntervalMs: Number(
    parseArg(process.argv, '--docling-poll-interval-ms') ??
      process.env.READEVA_DOCLING_POLL_INTERVAL_MS ??
      500,
  ),
  doclingTimeoutMs: Number(
    parseArg(process.argv, '--docling-timeout-ms') ?? process.env.READEVA_DOCLING_TIMEOUT_MS ?? 300_000,
  ),
  // 页解析并发上限（Issue #5）：与解析服务能力匹配，默认 2（docling_service 线程池
  // 同步为 2，共享已加载模型），最小 1；本机 2GB pagefile 建议不超过 2。
  parseConcurrency: Number(
    parseArg(process.argv, '--parse-concurrency') ?? process.env.READEVA_PARSE_CONCURRENCY ?? 2,
  ),
  // 背景扫全派发节流固定覆盖（毫秒）：>0 时使用固定间隔；0/未设置 = 动态 pacing
  // （间隔 = 最近转换耗时估计 × 系数）。
  parseSweepDelayMs: Number(
    parseArg(process.argv, '--parse-sweep-delay-ms') ?? process.env.READEVA_PARSE_SWEEP_DELAY_MS ?? 0,
  ),
  // 动态 pacing 系数：间隔 = 估计转换耗时 × 系数（默认 0.5；>0.5 时并发 2 出现 CPU 空隙）。
  parseSweepPacingFactor: Number(
    parseArg(process.argv, '--parse-sweep-pacing-factor') ??
      process.env.READEVA_PARSE_SWEEP_PACING_FACTOR ??
      0.5,
  ),
  // 客户端会话宽限期（毫秒，Issue #6）：超过该时长无客户端活动（阅读位置上报/
  // 进度轮询/状态轮询等）即视为客户端退出——完成已开始页、清除未开始队列。
  // 默认 300000（5 分钟）：浏览器隐藏标签页会节流页面内定时器（约 1 次/分钟），
  // 阅读视图内 8s 慢刷新心跳被稀释后仍需留足余量，避免正常阅读被误判退出；
  // 默认值必须大于客户端心跳间隔（docs/configuration.md 注明取舍）。
  clientGraceMs: Number(
    parseArg(process.argv, '--client-grace-ms') ?? process.env.READEVA_CLIENT_GRACE_MS ?? 300000,
  ),
  // ECDICT 离线词典目录（Issue #7）：构建产物所在目录（scripts/build-dictionary.mjs 产出）。
  ecdictDir:
    parseArg(process.argv, '--ecdict-dir') ??
    process.env.READEVA_ECDICT_DIR ??
    path.join(dataDirOption, 'dict', 'ecdict'),
  // MiniMax 翻译（Issue #8）：中国站（国内站）OpenAI 兼容接口，模型固定
  // MiniMax-M3.1-Flash；默认地址取国内站官方文档（https://api.minimax.cn/v1）。
  // 国际站（api.minimax.io）不使用——密钥与模型订阅按站区分；测试可用该变量指向 mock。
  minimaxBaseUrl:
    parseArg(process.argv, '--minimax-url') ??
    process.env.READEVA_MINIMAX_BASE_URL ??
    DEFAULT_MINIMAX_BASE_URL,
  // 指定密钥环境变量（Hans 确认本机已设置）：仅服务端读取，客户端不接触，
  // 接口响应不含密钥字段；未设置时翻译接口返回 503 与明确提示。
  minimaxApiKey: process.env[MINIMAX_API_KEY_ENV] ?? '',
  // 单次翻译超时（毫秒）：MiniMax-M3.1-Flash 为思考型模型，留足长译文余量。
  minimaxTimeoutMs: Number(
    parseArg(process.argv, '--minimax-timeout-ms') ?? process.env.READEVA_MINIMAX_TIMEOUT_MS ?? 120_000,
  ),
  // 个人词典 LLM 上游地址（Issue #85）：默认与翻译共用同一 MiniMax 接口与密钥；
  // 可单独覆盖（测试把词汇发现的 LLM 调用与翻译调用隔离到不同 mock）。
  vocabularyLlmBaseUrl:
    parseArg(process.argv, '--vocabulary-llm-url') ?? process.env.READEVA_VOCABULARY_LLM_BASE_URL ?? null,
};

if (!Number.isFinite(config.port) || config.port < 0 || config.port > 65535) {
  console.error(`无效端口: ${config.port}`);
  process.exit(1);
}

const library = new Library(config.dataDir);
const parseStore = new ParseStore(config.dataDir);
const doclingAdapter = config.doclingUrl
  ? new DoclingAdapter({
      baseUrl: config.doclingUrl,
      pollIntervalMs: Number.isFinite(config.doclingPollIntervalMs) ? config.doclingPollIntervalMs : 500,
      timeoutMs: Number.isFinite(config.doclingTimeoutMs) ? config.doclingTimeoutMs : 300_000,
    })
  : null;
// 译文存储：先于解析任务管理器构造（重新解析替换成功后需清除旧 parseId 绑定译文，Issue #9）。
const translationStore = new TranslationStore(config.dataDir);
// 保存产物存储（Issue #56）：先于解析任务管理器构造（替换成功后同样需清除旧绑定产物）。
const wordNoteStore = new WordNoteStore(config.dataDir);
// 个人词典存储与模拟来源词典（Issue #85）：资产身份独立于文档与 parseId；
// mock 词典缺失/损坏属部署错误，启动即失败（fail-fast）。
const vocabularyStore = new VocabularyStore(config.dataDir);
const vocabularyDictionary = new MockDictionary(path.join(__dirname, 'mock-dictionary.json'));
const parseTasks = doclingAdapter
  ? new ParseTaskManager({
      store: parseStore,
      adapter: doclingAdapter,
      library,
      translations: translationStore,
      wordNotes: wordNoteStore,
      concurrency: config.parseConcurrency,
      sweepDelayMs: config.parseSweepDelayMs,
      sweepPacingFactor: config.parseSweepPacingFactor,
      clientGraceMs: config.clientGraceMs,
    })
  : null;
// MiniMax 翻译适配层（Issue #8）：密钥仅服务端持有；未配置时接口给出明确提示。
const minimaxTranslator = new MiniMaxTranslator({
  apiKey: config.minimaxApiKey,
  baseUrl: config.minimaxBaseUrl,
  timeoutMs: config.minimaxTimeoutMs,
});
// 个人词典词汇发现适配层（Issue #85）：与翻译同一密钥，默认同一上游地址；
// 覆盖地址时与翻译调用隔离（测试用）。
const vocabularyTranslator = new MiniMaxTranslator({
  apiKey: config.minimaxApiKey,
  baseUrl: config.vocabularyLlmBaseUrl ?? config.minimaxBaseUrl,
  timeoutMs: config.minimaxTimeoutMs,
});
const app = express();
app.disable('x-powered-by');

// 托管浏览器应用（默认同源访问，服务地址可在界面中另行配置）。
app.use(express.static(path.join(repoRoot, 'web')));

// PDF.js 静态资源（渲染原页所需）。
const pdfjsRoot = path.join(repoRoot, 'node_modules', 'pdfjs-dist');
app.use('/vendor/pdfjs/build', express.static(path.join(pdfjsRoot, 'legacy', 'build'), { maxAge: '1d' }));
app.use('/vendor/pdfjs/cmaps', express.static(path.join(pdfjsRoot, 'cmaps'), { maxAge: '1d' }));
app.use(
  '/vendor/pdfjs/standard_fonts',
  express.static(path.join(pdfjsRoot, 'standard_fonts'), { maxAge: '1d' }),
);

/* ---------------- 成果包导出/导入（Issue #10） ---------------- */

// 成果包含内容块资源（图片 data URI 单页可达近 1MB，整包可达数百 MB）：导入/校验
// 端点使用独立的大 JSON 限额，且必须先于下方全局 1mb JSON 中间件注册
//（body-parser 对已解析的请求自动跳过，全局中间件不会重复解析）。
const bundleJson = express.json({ limit: '512mb' });

function resolveBundleDoc(req, res) {
  const doc = library.getDocument(req.params.id);
  if (!doc) {
    res.status(404).json({ error: 'document not found' });
    return null;
  }
  return doc;
}

// 导出：GET 返回成果包 JSON（附件下载）。关联一致快照：页解析 + 按 parseId 绑定
// 的译文 + 阅读位置 + PDF 内容身份 + 格式版本；不含 PDF。
app.get('/api/documents/:id/bundle', async (req, res, next) => {
  try {
    const doc = resolveBundleDoc(req, res);
    if (!doc) return;
    parseTasks?.touch(doc.id);
    const bundle = await buildBundle({ library, parseStore, translationStore, wordNoteStore, docId: doc.id });
    const safeName = `${doc.name.replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120) || 'readeva'}.readeva.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    // RFC 6266：ASCII 回退名 + filename*（保留 UTF-8 文档名）。
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="readeva-bundle-${doc.id.slice(0, 8)}.json"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    );
    res.json(bundle);
  } catch (err) {
    next(err);
  }
});

// 导入前校验（结构 + 内容身份，零写入）：返回冲突页数（已有 vs 缺失），供
// 三选择（覆盖已有页面 / 仅导入缺失页面 / 取消）。
app.post('/api/documents/:id/bundle/inspect', bundleJson, async (req, res, next) => {
  try {
    const doc = resolveBundleDoc(req, res);
    if (!doc) return;
    parseTasks?.touch(doc.id);
    const { validated, conflictPages, missingPages } = inspectBundle({
      bundle: req.body,
      doc,
      parseStore,
    });
    res.json({
      matched: true,
      document: { id: doc.id, name: doc.name, pageCount: doc.pageCount },
      bundle: {
        formatVersion: validated.formatVersion,
        exportedAt: validated.exportedAt,
        documentName: validated.document.name,
        pageCount: validated.pages.length,
      },
      conflicts: { conflictPages, missingPages },
    });
  } catch (err) {
    next(err);
  }
});

// 应用导入：bundle 以原始字节流上传（大包不重复序列化）；mode 放查询参数。
// mode = overwrite（覆盖已有页面）| missing（仅导入缺失页面）；取消由客户端不发起
// 本请求实现（校验端点零写入）。写入前重新执行全部校验，错误匹配零写入；
// 任一页写入成功后恢复包内阅读位置。
app.post('/api/documents/:id/bundle/import', bundleJson, async (req, res, next) => {
  try {
    const doc = resolveBundleDoc(req, res);
    if (!doc) return;
    parseTasks?.touch(doc.id);
    const result = await applyBundleImport({
      bundle: req.body,
      doc,
      parseStore,
      translationStore,
      wordNoteStore,
      library,
      mode: req.query.mode,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.use('/api', express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'readeva', version: APP_VERSION });
});

// 解析服务可用性（不含地址/密钥，供客户端提示「解析服务未配置」）。
app.get('/api/parse/service', (req, res) => {
  res.json({ configured: Boolean(doclingAdapter), engine: doclingAdapter ? 'docling' : null });
});

app.post(
  '/api/documents/import',
  // 导入以原始字节流上传，避免引入 multipart 依赖；文件名放在 x-filename 头。
  express.raw({ type: () => true, limit: '512mb' }),
  async (req, res, next) => {
    try {
      let name = '未命名.pdf';
      const rawHeader = req.get('x-filename');
      if (rawHeader) {
        let decoded;
        try {
          decoded = decodeURIComponent(rawHeader);
        } catch {
          // 非法编码（审查建议：客户端错误返回 400 而非 500）。
          return res.status(400).json({ error: 'invalid x-filename header encoding' });
        }
        const basename = path.basename(decoded.replace(/[\\/]+/g, '_')).trim();
        if (basename) name = basename;
        if (!/\.pdf$/i.test(name)) name += '.pdf';
        name = name.slice(0, 200);
      }
      const result = await library.importPdf(req.body, name);
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/documents', (req, res) => {
  res.json({ documents: library.listDocuments() });
});

app.get('/api/documents/:id', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ error: 'document not found' });
  // 打开文档 = 客户端活动（会话存续，Issue #6）。
  parseTasks?.touch(doc.id);
  res.json({ document: doc });
});

// 删除书库文档（Issue #11）：确认由客户端对话框实现（取消零请求）；服务端执行
// 标记先行的有序删除——
// ⓪ 调度内存态同步清理：未开始任务移除（队列/置顶/重解析标记），运行中任务
//    返回后被写前存在性检查丢弃——不重建被删除成果（验收 3）；
// ① 删除标记：documents.json 条目移除并原子写回（内存 documents 同步，此后所有
//    按 getDocument 判定的既有端点自然 404；重开/重启不恢复已删除记录，验收 4）；
// ② 成果移除：书库 PDF 副本、阅读位置（library）；解析页记录与状态索引
//    （parseStore.deleteDoc）；译文（translationStore.deleteDoc）。
// 导入源文件不在书库内（导入时复制到书库），删除不触碰任何导入源路径（验收 2）。
// 已删除文档重复删除：404（同其他端点语义）。
app.delete('/api/documents/:id', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    // ⓪ 调度器内存态同步清理（未配置解析服务时无调度器可清）：未开始任务即刻
    //    摘除（队列/置顶/重解析标记）——在首个 await 之前完成，消除「运行中页
    //    完成 → pump 派发下一页」与队列清除之间的竞态窗口（与 #6 到期处置在
    //    takeNext 中同步处置同策略）。运行中任务不取消：返回后被写前存在性
    //    检查丢弃（删除标记已先行落盘，验收 3）。
    parseTasks?.handleDocumentDeleted(doc.id);
    // ① 删除标记：documents.json 条目移除并原子写回（内存 documents 同步，此后
    //    所有按 getDocument 判定的既有端点自然 404；重开/重启不恢复，验收 4）。
    const { warnings } = await library.deleteDocument(doc.id);
    // ② 成果目录移除（标记已落盘，无并发写竞态；逐项尽力删除，失败记 warnings）。
    warnings.push(...(await parseStore.deleteDoc(doc.id)));
    warnings.push(...(await translationStore.deleteDoc(doc.id)));
    warnings.push(...(await wordNoteStore.deleteDoc(doc.id)));
    for (const warning of warnings) {
      console.warn(`document deletion residual (doc=${doc.id}): ${warning}`);
    }
    res.json({ deleted: true, id: doc.id, warnings });
  } catch (err) {
    next(err);
  }
});

app.get('/api/documents/:id/file', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc || !library.hasPdf(doc.id)) {
    return res.status(404).json({ error: 'document not found' });
  }
  parseTasks?.touch(doc.id);
  // 内容寻址副本，字节永不变更，可长期缓存。
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('application/pdf');
  res.sendFile(library.pdfPath(doc.id));
});

app.get('/api/documents/:id/progress', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) {
      return res.status(404).json({ error: 'document not found' });
    }
    parseTasks?.touch(doc.id);
    res.json({ progress: await library.getProgress(req.params.id) });
  } catch (err) {
    next(err);
  }
});

app.put('/api/documents/:id/progress', async (req, res, next) => {
  try {
    const { page, zoom } = req.body ?? {};
    if (!Number.isFinite(Number(page)) || !Number.isFinite(Number(zoom))) {
      return res.status(400).json({ error: 'page and zoom must be numbers' });
    }
    const progress = await library.setProgress(req.params.id, page, zoom);
    // 阅读位置保存 = 客户端活动（会话存续，Issue #6）。
    parseTasks?.touch(req.params.id);
    res.json({ progress });
  } catch (err) {
    if (err.status === 404) {
      return res.status(404).json({ error: 'document not found' });
    }
    next(err);
  }
});

// 客户端会话状态（Issue #6）：只读观察端点，不刷新 lastSeen。
// 未配置解析服务时返回 supported:false（无可到期处置的队列）。
app.get('/api/documents/:id/session', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ error: 'document not found' });
  if (!parseTasks) return res.json({ documentId: doc.id, supported: false });
  res.json(parseTasks.sessionInfo(doc.id));
});

/* ---------------- 页解析（Issue #3） ---------------- */

function resolvePageParam(req, res) {
  const doc = library.getDocument(req.params.id);
  if (!doc) {
    res.status(404).json({ error: 'document not found' });
    return null;
  }
  const page = Math.floor(Number(req.params.page));
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    res.status(400).json({ error: `page must be an integer in [1, ${doc.pageCount}]` });
    return null;
  }
  return page;
}

function parseStatusPayload(docId, page) {
  if (parseTasks?.isRunning(docId, page)) {
    const payload = { page, status: 'running' };
    // 重新解析中（Issue #9）：客户端据此展示「正在重新解析…」。
    if (parseTasks.isReparse(docId, page)) payload.reparse = true;
    return payload;
  }
  if (parseTasks?.isQueued(docId, page)) {
    const payload = { page, status: 'queued' };
    if (parseTasks.isReparse(docId, page)) payload.reparse = true;
    const position = parseTasks.queuePosition(docId, page);
    if (position >= 0) payload.queuePosition = position;
    return payload;
  }
  // 重新解析失败（Issue #9）：原解析与译文保留（不落盘失败记录），失败原因仅在
  // 内存反馈；payload 附带保留的原解析身份供客户端继续展示旧内容。
  const reparseFailure = parseTasks?.getReparseFailure(docId, page);
  if (reparseFailure) {
    return {
      page,
      status: 'failed',
      error: reparseFailure.error,
      reparseFailed: true,
      parseId: parseStore.getStatus(docId, page)?.parseId ?? null,
      updatedAt: reparseFailure.failedAt,
    };
  }
  // 轻量状态（B1）：单页状态轮询不读内容块，只取状态字段。
  const record = parseStore.getStatus(docId, page);
  if (!record) return { page, status: 'idle' };
  const payload = {
    page,
    status: record.status,
    updatedAt: record.updatedAt,
  };
  if (record.status === 'succeeded') payload.parseId = record.parseId;
  if (record.status === 'failed') payload.error = record.error;
  return payload;
}

// 页解析请求（幂等：进行中不重复启动，已完成直接复用不重新解析）。
app.post('/api/documents/:id/pages/:page/parse', (req, res, next) => {
  try {
    const page = resolvePageParam(req, res);
    if (page === null) return;
    if (!doclingAdapter) {
      return res.status(503).json({ error: 'docling service not configured' });
    }
    // 解析请求 = 客户端活动（会话存续，Issue #6）。
    parseTasks.touch(req.params.id);
    const outcome = parseTasks.start(req.params.id, page);
    if (outcome === 'reused') {
      const payload = parseStatusPayload(req.params.id, page);
      return res.json({ ...payload, reused: true });
    }
    if (outcome === 'running') {
      return res.status(200).json({ page, status: 'running' });
    }
    // started：并发空闲时立即开始；占满时进入队列（仍为 202 已接受）。
    const state = parseTasks.stateOf(req.params.id, page);
    res.status(202).json({ page, status: state === 'queued' ? 'queued' : 'running' });
  } catch (err) {
    next(err);
  }
});

// 任务状态：idle（未开始）/ queued（排队）/ running（已开始）/ succeeded / failed。
app.get('/api/documents/:id/pages/:page/parse', (req, res) => {
  const page = resolvePageParam(req, res);
  if (page === null) return;
  // 状态轮询 = 客户端活动（会话存续，Issue #6）。
  parseTasks?.touch(req.params.id);
  res.json(parseStatusPayload(req.params.id, page));
});

// 重新解析请求（Issue #9）：对指定页强制重新解析，新结果成功后整体替换该页解析
// 并清除旧 parseId 绑定的译文；失败保留原解析与译文（状态端点 reparseFailed 反馈）。
// - 进行中（含排队/运行中的重新解析）：200 不重复启动（同一页不并发两个解析任务）；
// - 已完成页：202 标记替换语义入队（沿用 #5 调度：置顶 + 并发上限）；
// - 未开始/失败页：无旧解析可替换，等同显式解析请求（202）；
// - 未配置解析服务：503。
app.post('/api/documents/:id/pages/:page/reparse', (req, res, next) => {
  try {
    const page = resolvePageParam(req, res);
    if (page === null) return;
    if (!doclingAdapter) {
      return res.status(503).json({ error: 'docling service not configured' });
    }
    // 重新解析请求 = 客户端活动（会话存续，Issue #6）。
    parseTasks.touch(req.params.id);
    const outcome = parseTasks.startReparse(req.params.id, page);
    if (outcome === 'running') {
      return res
        .status(200)
        .json({ page, status: 'running', reparse: parseTasks.isReparse(req.params.id, page) });
    }
    // started：并发空闲时立即开始；占满时置顶排队（仍为 202 已接受）。
    const state = parseTasks.stateOf(req.params.id, page);
    res.status(202).json({
      page,
      status: state === 'queued' ? 'queued' : 'running',
      reparse: parseTasks.isReparse(req.params.id, page),
    });
  } catch (err) {
    next(err);
  }
});

// 结果获取（仅成功后可得；按页返回解析身份、结构、文字及可用位置）。
app.get('/api/documents/:id/pages/:page/parse/result', (req, res) => {
  const page = resolvePageParam(req, res);
  if (page === null) return;
  // 结果获取 = 客户端活动（会话存续，Issue #6）。
  parseTasks?.touch(req.params.id);
  const record = parseStore.getRecord(req.params.id, page);
  if (!record || record.status !== 'succeeded') {
    return res.status(404).json({ error: 'parse result not found' });
  }
  // 防御：无论落盘记录来自哪个版本，绝不通过接口暴露解析服务地址（审查 B1）。
  const { serviceUrl, ...meta } = record.meta ?? {};
  res.json({
    parse: {
      documentId: record.documentId,
      page: record.page,
      status: record.status,
      parseId: record.parseId,
      blocks: record.blocks,
      // Issue #35 布局数据（区域树 + 行级文字单元）；旧记录无此字段 → null，
      // 客户端以旧版块列表呈现并提示可重新解析。
      layout: record.layout ?? null,
      meta,
      updatedAt: record.updatedAt,
    },
  });
});

// 阅读页优先级更新（Issue #5）：阅读位置变化 → 服务端按「当前页及后续页优先，
// 其余降级」重排未开始任务；不影响进行中的页；已完成/失败页不入队。
app.put('/api/documents/:id/reading-position', (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = Number(req.body?.page);
    if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
      return res.status(400).json({ error: `page must be an integer in [1, ${doc.pageCount}]` });
    }
    if (!parseTasks) {
      // 未配置解析服务：无可调度任务，位置本身有效（不视为错误）。
      return res.json({ documentId: doc.id, page, scheduled: false });
    }
    parseTasks.updateReadingPosition(doc.id, page);
    res.json({
      documentId: doc.id,
      page,
      scheduled: true,
      progress: parseTasks.progress(doc.id),
    });
  } catch (err) {
    next(err);
  }
});

// 整本解析进度查询（Issue #5）：逐页状态 + 整体进度 + 失败原因 + 批量操作进度
// （Issue #36：retry-failed / reparse-all 的完成数与失败页数）；
// 基于 parse-store 轻量状态索引构建（B1：不逐轮全量读盘），服务重启后进度不丢。
// 进度轮询同时作为客户端会话心跳（Issue #6）。
app.get('/api/documents/:id/parse/progress', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ error: 'document not found' });
  parseTasks?.touch(doc.id);
  const progress = buildParseProgress({
    store: parseStore,
    library,
    tasks: parseTasks,
    docId: doc.id,
  });
  res.json(progress);
});

/* ---------------- 批量重新解析（Issue #36） ---------------- */

/** 可选的当前阅读页参数（body.page）：用于失败页/全部重解析的优先级排序。 */
function resolveOptionalPage(req, res, doc) {
  const raw = req.body?.page;
  if (raw === undefined || raw === null) return undefined;
  const page = Number(raw);
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    res.status(400).json({ error: `page must be an integer in [1, ${doc.pageCount}]` });
    return null;
  }
  return page;
}

// 仅解析失败页（Issue #36）：严格选择运行失败且没有任何解析结果的页置顶重试
//（保留旧成果的失败页不在范围；尚未解析页继续正常调度）。当前阅读页可选传入。
app.post('/api/documents/:id/parse/retry-failed', (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    if (!doclingAdapter) {
      return res.status(503).json({ error: 'docling service not configured' });
    }
    const page = resolveOptionalPage(req, res, doc);
    if (page === null) return;
    parseTasks.touch(doc.id);
    const outcome = parseTasks.startRetryFailed(doc.id, { page });
    res.json({
      documentId: doc.id,
      pageCount: doc.pageCount,
      retriedPages: outcome.pages,
      batch: outcome.batch,
    });
  } catch (err) {
    next(err);
  }
});

// 全部重新解析（Issue #36）：对当前打开的整份 PDF 逐页重新解析（当前页优先调度）。
// 已成功页成功后整体替换并清除旧绑定译文；失败保留旧成果。当前阅读页可选传入。
app.post('/api/documents/:id/parse/reparse-all', (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    if (!doclingAdapter) {
      return res.status(503).json({ error: 'docling service not configured' });
    }
    const page = resolveOptionalPage(req, res, doc);
    if (page === null) return;
    parseTasks.touch(doc.id);
    const outcome = parseTasks.startReparseAll(doc.id, { page });
    res.status(202).json({
      documentId: doc.id,
      pageCount: doc.pageCount,
      scheduled: outcome.total,
      batch: outcome.batch,
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 选词查词：ECDICT 离线词典（Issue #7） ---------------- */

const dictionaryStore = new DictionaryStore(config.ecdictDir);

// 词条查询：200 { entry, license, dataSources } / 404 未收录（含超长查询）/
// 503 词典数据未准备 / 400 非法参数（缺 word / 仅空白）。
// 纯本地查询（内存索引 + 文件切片），不访问网络；首版不维护查词历史。
app.get('/api/dictionary/lookup', async (req, res, next) => {
  try {
    const key = normalizeLookupKey(req.query.word);
    if (!key) {
      return res.status(400).json({ error: 'word query parameter is required' });
    }
    // 超长查询与「未收录」同一语义：整段选文必然不在词典里，报非法参数没有意义。
    if (key.length > MAX_LOOKUP_LENGTH) {
      return res.status(404).json({ error: 'entry not found' });
    }
    let entry;
    try {
      entry = await dictionaryStore.lookup(key);
    } catch (err) {
      if (err instanceof DictionaryNotPreparedError) {
        return res.status(503).json({ error: 'dictionary data not prepared' });
      }
      throw err;
    }
    if (!entry) return res.status(404).json({ error: 'entry not found' });
    // 归因（许可 + 上游数据来源）：来自构建产物 manifest，缺字段时用内嵌常量。
    const attribution = dictionaryStore.getAttribution();
    res.json({
      entry,
      license: attribution?.license ?? null,
      dataSources: attribution?.dataSources ?? null,
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 选择查询：查词回退与选文预览（Issue #55，临时查询不持久化） ---------------- */

/** 词解释句子上下文长度上限（字符）：来自当前解析原文的句子，防御性截断。 */
const MAX_WORD_CONTEXT_LENGTH = 2000;

// 整词查词（Issue #55）：词典命中直接返回词条；词典未收录自动回退带所在句子
// 上下文的 LLM 解释并标注来源；词典故障明确报告（dictionaryError）并同时走 LLM。
// 临时查询：不写入任何持久阅读产物；请求校验先于任何外部调用。
// - 200 { source:'dictionary', entry, license, dataSources }  词典命中（不调用 LLM）；
// - 200 { source:'llm', explanation, model, dictionaryError }  未收录/故障回退 LLM；
// - 400 非法参数（缺 word/仅空白/超长/缺 parseId）；404 未知文档；
// - 409 parseId 与当前页解析不一致；503 LLM 未配置；502 LLM 失败。
app.post('/api/documents/:id/pages/:page/word-lookup', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    // 查词请求 = 客户端活动（会话存续，Issue #6）。
    parseTasks?.touch(doc.id);

    const body = req.body ?? {};
    const rawWord = typeof body.word === 'string' ? body.word.trim() : '';
    const key = normalizeLookupKey(rawWord);
    if (!key) return res.status(400).json({ error: 'word is required' });
    if (key.length > MAX_LOOKUP_LENGTH) {
      return res.status(400).json({ error: `word exceeds ${MAX_LOOKUP_LENGTH} characters` });
    }
    const context =
      typeof body.context === 'string' ? body.context.trim().slice(0, MAX_WORD_CONTEXT_LENGTH) : '';
    const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });

    // 词与上下文来自当前页解析的原文：解析已替换/不可用时拒绝（与译文请求同语义）。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    // 1) 词典命中：纯本地查询，直接返回词条（不调用 LLM）。
    let dictionaryError = null;
    let entry = null;
    try {
      entry = await dictionaryStore.lookup(key);
    } catch (err) {
      // 词典故障（未准备/损坏）：明确报告并继续 LLM 回退（验收：词典故障明确报告，同时走 LLM）。
      dictionaryError =
        err instanceof DictionaryNotPreparedError
          ? 'dictionary data not prepared'
          : `dictionary lookup failed: ${err.message}`;
    }
    if (entry) {
      const attribution = dictionaryStore.getAttribution();
      return res.json({
        source: 'dictionary',
        word: rawWord,
        entry,
        license: attribution?.license ?? null,
        dataSources: attribution?.dataSources ?? null,
      });
    }

    // 2) 词典未收录/故障 → LLM 解释（带所在句子上下文，标注来源与引擎）。
    if (!minimaxTranslator.configured) {
      // 未配置时保留已算出的词典故障说明：客户端能同时报告两类故障。
      return res.status(503).json({ error: 'translation service not configured', dictionaryError });
    }
    try {
      const explained = await minimaxTranslator.explainWord({ word: rawWord, sentence: context });
      return res.json({
        source: 'llm',
        word: rawWord,
        explanation: explained.text,
        model: explained.model,
        dictionaryError,
      });
    } catch (err) {
      if (!(err instanceof MinimaxServiceError)) throw err;
      return res.status(502).json({ error: `word explanation failed: ${err.message}` });
    }
  } catch (err) {
    next(err);
  }
});

// 选文翻译预览（Issue #55）：拖选释放后的整体翻译，临时查询不落盘——
// 与 POST /translations 的区别是不写入任何译文存储（预览 ≠ 保存）。
// - 200 { text, model, targetLanguage, parseId, page }；
// - 400 非法参数（缺 parseId/text、选文仅空白或超长）；404 未知文档；
// - 409 parseId 不一致；503 未配置；502 翻译失败。
app.post('/api/documents/:id/pages/:page/selection-preview', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    parseTasks?.touch(doc.id);

    const body = req.body ?? {};
    const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });
    const targetLanguage =
      typeof body.targetLanguage === 'string' && body.targetLanguage.trim()
        ? body.targetLanguage.trim().slice(0, 32)
        : DEFAULT_TARGET_LANGUAGE;
    if (!/^[A-Za-z0-9_-]+$/.test(targetLanguage)) {
      return res.status(400).json({ error: 'targetLanguage must be a language code' });
    }
    const normalized = normalizeSelectionText(body.text);
    if (!normalized) return res.status(400).json({ error: 'source.text is required' });
    if (normalized.length > MAX_TRANSLATION_SOURCE_LENGTH) {
      return res
        .status(400)
        .json({ error: `source.text exceeds ${MAX_TRANSLATION_SOURCE_LENGTH} characters` });
    }

    // 选文来自当前页解析的原文：解析已替换/不可用时拒绝（在途旧请求不污染新解析）。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    if (!minimaxTranslator.configured) {
      return res.status(503).json({ error: 'translation service not configured' });
    }

    let translated;
    try {
      // 与持久译文请求共用在途去重：同文本并发预览/翻译只调用一次上游。
      const dedupKey = `${doc.id}|${parseId}|${selectionSourceKey(normalized)}|${targetLanguage}`;
      translated = await translateOnce(dedupKey, { text: normalized, targetLanguage });
    } catch (err) {
      if (!(err instanceof MinimaxServiceError)) throw err;
      return res.status(502).json({ error: `translation failed: ${err.message}` });
    }
    // 临时查询：到此为止，不写入任何译文存储。
    res.json({
      text: translated.text,
      model: translated.model,
      targetLanguage,
      parseId,
      page,
    });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 选文与内容块翻译：MiniMax（Issue #8） ---------------- */

/**
 * 从页解析记录中提取内容块的待翻译源文本（服务端自行提取，客户端只传块 id，
 * 保证译文与解析内容一致）。图片等无文本块返回 null（不支持翻译）。
 */
function extractBlockSourceText(block) {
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
    default:
      return null;
  }
}

/**
 * 区域源文本（Issue #36 区域翻译）：按行级单元顺序以换行连接——区域原文保留
 * 原始行边界（每个单元一行）。单元列表来自页解析记录的布局数据（与阅读器
 * 展示同源），保证译文与解析内容一致。
 */
function extractRegionSourceText(layout, regionId) {
  const units = Array.isArray(layout?.textUnits) ? layout.textUnits : [];
  return units
    .filter((unit) => unit?.regionId === regionId)
    .map((unit) => (typeof unit.text === 'string' ? unit.text : ''))
    .filter((text) => text.trim())
    .join('\n');
}

/** 同一译文（同文档+解析+来源+语言）的在途请求去重：双击/重复点击只翻译一次。 */
const translationInFlight = new Map();

function translateOnce(key, params) {
  const existing = translationInFlight.get(key);
  if (existing) return existing;
  const wrapped = minimaxTranslator.translate(params).finally(() => {
    if (translationInFlight.get(key) === wrapped) translationInFlight.delete(key);
  });
  translationInFlight.set(key, wrapped);
  return wrapped;
}

// 翻译服务可用性（不含地址/密钥，供客户端提示「翻译服务未配置」）。
app.get('/api/translate/service', (req, res) => {
  res.json({
    configured: minimaxTranslator.configured,
    model: MINIMAX_MODEL,
    defaultTargetLanguage: DEFAULT_TARGET_LANGUAGE,
  });
});

// 翻译请求（选文或内容块 → 译文）：
// - 200 { reused: true }  已有对应译文直接复用（不调用翻译服务、不重复落盘）；
// - 201 { reused: false } 新翻译完成并自动保存（事务式：成功才写入）；
// - 409 parseId 与当前页解析不一致（含解析替换期间返回的旧请求——不写入新解析）；
// - 400 非法参数（缺 parseId/来源、选文超长、块不存在或无文本）；
// - 404 未知文档；503 翻译服务未配置；502 翻译失败（失败不写入任何译文）。
app.post('/api/documents/:id/pages/:page/translations', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    // 翻译请求 = 客户端活动（会话存续，Issue #6）。
    parseTasks?.touch(doc.id);

    const body = req.body ?? {};
    const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });
    const targetLanguage =
      typeof body.targetLanguage === 'string' && body.targetLanguage.trim()
        ? body.targetLanguage.trim().slice(0, 32)
        : DEFAULT_TARGET_LANGUAGE;
    if (!/^[A-Za-z0-9_-]+$/.test(targetLanguage)) {
      return res.status(400).json({ error: 'targetLanguage must be a language code' });
    }

    const source = body.source ?? {};
    let sourceKind;
    let blockId = null;
    let regionId = null;
    let sourceText = null;
    let sourceKey;
    if (source.kind === 'block') {
      sourceKind = 'block';
      blockId = typeof source.blockId === 'string' ? source.blockId.trim() : '';
      if (!/^[\w.-]{1,64}$/.test(blockId)) {
        return res.status(400).json({ error: 'source.blockId is required' });
      }
      sourceKey = blockSourceKey(blockId);
    } else if (source.kind === 'region') {
      // 区域翻译（Issue #36）：整个区域的行级文字作为源文本，绑定解析身份与区域。
      sourceKind = 'region';
      regionId = typeof source.regionId === 'string' ? source.regionId.trim() : '';
      if (!/^[\w.-]{1,64}$/.test(regionId)) {
        return res.status(400).json({ error: 'source.regionId is required' });
      }
      sourceKey = regionSourceKey(regionId);
    } else if (source.kind === 'selection') {
      sourceKind = 'selection';
      const normalized = normalizeSelectionText(source.text);
      if (!normalized) {
        return res.status(400).json({ error: 'source.text is required' });
      }
      if (normalized.length > MAX_TRANSLATION_SOURCE_LENGTH) {
        return res
          .status(400)
          .json({ error: `source.text exceeds ${MAX_TRANSLATION_SOURCE_LENGTH} characters` });
      }
      sourceKey = selectionSourceKey(normalized);
      sourceText = normalized;
    } else {
      return res.status(400).json({ error: 'source.kind must be "block", "region" or "selection"' });
    }

    // 译文与页解析身份绑定：请求必须针对当前页解析（旧解析的译文请求直接拒绝）。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    // 内容块来源：块必须存在于当前解析结果且携带可翻译文本。
    if (sourceKind === 'block') {
      const block = (current.blocks ?? []).find((b) => b?.id === blockId);
      if (!block) {
        return res.status(400).json({ error: 'block not found in page parse result' });
      }
      const text = extractBlockSourceText(block);
      if (text === null || !text.trim()) {
        return res.status(400).json({ error: 'block has no translatable text' });
      }
      sourceText = text;
    }

    // 区域来源（Issue #36）：区域必须存在于当前解析的布局数据且携带行级文字；
    // 旧版解析成果（无布局数据）不提供区域翻译。
    if (sourceKind === 'region') {
      const layout = current.layout;
      if (!layout || !Array.isArray(layout.regions)) {
        return res.status(400).json({ error: 'page parse has no layout data' });
      }
      if (!layout.regions.some((region) => region?.id === regionId)) {
        return res.status(400).json({ error: 'region not found in page parse layout' });
      }
      const text = extractRegionSourceText(layout, regionId);
      if (!text.trim()) {
        return res.status(400).json({ error: 'region has no translatable text' });
      }
      sourceText = text;
    }

    // 已有对应译文直接复用：不重复翻译。
    const existing = translationStore.find(doc.id, parseId, sourceKey, targetLanguage);
    if (existing) {
      return res.status(200).json({ reused: true, translation: existing });
    }

    if (!minimaxTranslator.configured) {
      return res.status(503).json({ error: 'translation service not configured' });
    }

    // 事务式：翻译成功才写入；失败不落任何记录。
    let translated;
    try {
      const dedupKey = `${doc.id}|${parseId}|${sourceKey}|${targetLanguage}`;
      translated = await translateOnce(dedupKey, {
        text: sourceText,
        targetLanguage,
      });
    } catch (err) {
      if (!(err instanceof MinimaxServiceError)) throw err;
      return res.status(502).json({ error: `translation failed: ${err.message}` });
    }

    // 防污染 + 删除联动（Issue #11）：最终校验与写入按文档串行（与删除标记互斥）——
    // 解析替换期间返回的旧翻译响应不得写入新解析；文档已删除的在途翻译直接丢弃
    //（不写译文、不建目录，不重建被删除成果，验收 3：运行中结果迟到不落盘）。
    const outcome = await library.withDocLock(doc.id, async () => {
      if (!library.getDocument(doc.id)) return { deleted: true };
      // 落盘前再次校验 parseId 仍与当前页解析一致（不一致一律丢弃，不产生任何写入）。
      const latest = parseStore.getRecord(doc.id, page);
      if (!latest || latest.status !== 'succeeded' || latest.parseId !== parseId) {
        return { conflict: true, parseId: latest?.parseId ?? null };
      }

      const now = new Date().toISOString();
      const entry = {
        id: translationId(sourceKey, targetLanguage),
        documentId: doc.id,
        parseId,
        page,
        sourceKind,
        blockId,
        // 区域译文绑定区域 id（Issue #36）；其余来源为 null。
        regionId: sourceKind === 'region' ? regionId : null,
        sourceKey,
        // 块/区域译文不重复存源文本（解析记录本身就是源）；选文存归一化源文本供展示与复用。
        sourceText: sourceKind === 'selection' ? sourceText : null,
        targetLanguage,
        text: translated.text,
        model: translated.model,
        createdAt: now,
        updatedAt: now,
      };
      await translationStore.save(doc.id, parseId, entry);
      return { entry };
    });
    if (outcome.deleted) {
      return res.status(404).json({ error: 'document not found' });
    }
    if (outcome.conflict) {
      return res
        .status(409)
        .json({ error: 'page parse replaced during translation', parseId: outcome.parseId });
    }
    res.status(201).json({ reused: false, translation: outcome.entry });
  } catch (err) {
    next(err);
  }
});

// 取回当前页解析绑定的全部译文（客户端重开/重连恢复与复用的数据源）：
// 译文按 parseId 读取——页解析被替换后旧译文不再出现（只返回当前解析的译文）。
app.get('/api/documents/:id/pages/:page/translations', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ error: 'document not found' });
  const page = resolvePageParam(req, res);
  if (page === null) return;
  // 取回译文 = 客户端活动（会话存续，Issue #6）。
  parseTasks?.touch(doc.id);
  const current = parseStore.getRecord(doc.id, page);
  // 未解析/解析失败/解析进行中：没有可绑定的解析身份，无译文。
  if (!current || current.status !== 'succeeded') {
    return res.json({ page, parseId: null, translations: [] });
  }
  res.json({
    page,
    parseId: current.parseId,
    translations: translationStore.list(doc.id, current.parseId),
  });
});

// 删除译文（与 POST 同键：文档 + parseId + 来源 + 目标语言）：
// - 200 { deleted: true } 删除成功并落盘（同文件串行链，与保存一致）；
// - 404 未知来源（该键无译文）；
// - 409 parseId 与当前页解析不一致（与 POST 同语义）；
// - 400 非法参数；404 未知文档。
app.delete('/api/documents/:id/pages/:page/translations', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    parseTasks?.touch(doc.id);

    const body = req.body ?? {};
    const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });
    const targetLanguage =
      typeof body.targetLanguage === 'string' && body.targetLanguage.trim()
        ? body.targetLanguage.trim().slice(0, 32)
        : DEFAULT_TARGET_LANGUAGE;
    if (!/^[A-Za-z0-9_-]+$/.test(targetLanguage)) {
      return res.status(400).json({ error: 'targetLanguage must be a language code' });
    }
    const source = body.source ?? {};
    let sourceKey;
    if (source.kind === 'block') {
      const blockId = typeof source.blockId === 'string' ? source.blockId.trim() : '';
      if (!/^[\w.-]{1,64}$/.test(blockId)) {
        return res.status(400).json({ error: 'source.blockId is required' });
      }
      sourceKey = blockSourceKey(blockId);
    } else if (source.kind === 'region') {
      // 区域译文删除（Issue #36）：与 POST 同键（region:<regionId>）。
      const regionId = typeof source.regionId === 'string' ? source.regionId.trim() : '';
      if (!/^[\w.-]{1,64}$/.test(regionId)) {
        return res.status(400).json({ error: 'source.regionId is required' });
      }
      sourceKey = regionSourceKey(regionId);
    } else if (source.kind === 'selection') {
      const normalized = normalizeSelectionText(source.text);
      if (!normalized) {
        return res.status(400).json({ error: 'source.text is required' });
      }
      sourceKey = selectionSourceKey(normalized);
    } else {
      return res.status(400).json({ error: 'source.kind must be "block", "region" or "selection"' });
    }

    // parseId 一致性（与 POST 同语义）：旧解析的删除请求直接拒绝。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    const removed = await translationStore.remove(doc.id, parseId, sourceKey, targetLanguage);
    if (!removed) {
      return res.status(404).json({ error: 'translation not found' });
    }
    res.json({ deleted: true, translation: removed });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 保存产物：单词释义（Issue #56） ---------------- */

// 显式保存查询结果（Issue #56，Issue #57 起复用于选文译文）：仅成功结果由客户端显式
// 保存；未保存的预览不成为持久结果。产物身份 = noteIdentity(sourceText, resultText)
// （SHA-256，仅由原文与结果内容的确定无歧义编码产生——不含位置/锚点、时间与查询
// 类型）；同一保存集合内相同身份只有一块：重复保存 200 duplicated 返回原块（保留
// 原插入位置），原文或结果不同可并存（含同文不同答案），跨种类同内容同身份。
// - 原文内容规范字段为 sourceText（选文译文传选文文本）；word 为 #56 单词释义的
//   既有字段别名，两者同时提供时以 sourceText 为准。
// - kind：'dictionary' | 'llm' | 'translation'（展示标注，不参与身份）；targetLanguage
//   为可选展示注记（选文译文默认中文）。
// - 201 { saved:true, note } 新产物落盘；200 { saved:false, duplicated:true, note } 命中已有产物；
// - 400 非法参数（缺原文/结果/kind/parseId、锚点或范围非法、超长）；404 未知文档；
// - 409 parseId 与当前页解析不一致（含解析不可用/已替换）。
app.post('/api/documents/:id/pages/:page/word-notes', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    // 保存请求 = 客户端活动（会话存续，Issue #6）。
    parseTasks?.touch(doc.id);

    const body = req.body ?? {};
    const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });
    // 原文内容：sourceText 规范字段，word 为既有别名（同时提供时以 sourceText 为准）。
    const rawSourceText =
      typeof body.sourceText === 'string' ? body.sourceText : typeof body.word === 'string' ? body.word : '';
    const sourceText = rawSourceText.trim();
    if (!sourceText) return res.status(400).json({ error: 'sourceText is required' });
    if (sourceText.length > MAX_WORD_NOTE_TEXT_LENGTH) {
      return res.status(400).json({ error: `sourceText exceeds ${MAX_WORD_NOTE_TEXT_LENGTH} characters` });
    }
    const resultText = typeof body.resultText === 'string' ? body.resultText.trim() : '';
    if (!resultText) return res.status(400).json({ error: 'resultText is required' });
    if (resultText.length > MAX_WORD_NOTE_TEXT_LENGTH) {
      return res.status(400).json({ error: `resultText exceeds ${MAX_WORD_NOTE_TEXT_LENGTH} characters` });
    }
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!WORD_NOTE_KINDS.has(kind)) {
      return res.status(400).json({ error: 'kind must be "dictionary", "llm" or "translation"' });
    }
    let model = null;
    if (body.model !== undefined && body.model !== null) {
      if (typeof body.model !== 'string' || body.model.trim().length > 128) {
        return res.status(400).json({ error: 'model is invalid' });
      }
      model = body.model.trim();
    }
    // 目标语言注记（Issue #57 选文译文默认中文）：展示标注，不参与产物内容身份。
    let targetLanguage = null;
    if (body.targetLanguage !== undefined && body.targetLanguage !== null) {
      if (typeof body.targetLanguage !== 'string' || body.targetLanguage.trim().length > 32) {
        return res.status(400).json({ error: 'targetLanguage is invalid' });
      }
      targetLanguage = body.targetLanguage.trim();
    }
    const anchorUnitId = typeof body.anchorUnitId === 'string' ? body.anchorUnitId.trim() : '';
    if (!WORD_NOTE_ID_PART_PATTERN.test(anchorUnitId)) {
      return res.status(400).json({ error: 'anchorUnitId is required' });
    }
    const sourceRanges = validateWordNoteSourceRanges(body.sourceRanges);
    if (sourceRanges === null) {
      return res.status(400).json({ error: 'sourceRanges is invalid' });
    }

    // 产物与页解析身份绑定：请求必须针对当前页解析（旧解析的保存请求直接拒绝）。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    // 防污染 + 删除联动（Issue #11）：最终校验与写入按文档串行（与删除标记互斥）——
    // 文档已删除的在途保存直接丢弃（不写产物、不建目录，不重建被删除成果）；
    // 落盘前复核 parseId 仍与当前页解析一致。
    const noteId = noteIdentity(sourceText, resultText);
    const outcome = await library.withDocLock(doc.id, async () => {
      if (!library.getDocument(doc.id)) return { deleted: true };
      const latest = parseStore.getRecord(doc.id, page);
      if (!latest || latest.status !== 'succeeded' || latest.parseId !== parseId) {
        return { conflict: true, parseId: latest?.parseId ?? null };
      }
      // 同一保存集合内相同身份只有一块：命中返回原块（调用方 duplicated 响应，
      // 客户端定位已有块、保持原插入位置）。
      const existing = wordNoteStore.find(doc.id, parseId, noteId);
      if (existing) return { duplicated: true, note: existing };
      const entry = {
        id: noteId,
        documentId: doc.id,
        parseId,
        page,
        sourceText,
        resultText,
        kind,
        model,
        targetLanguage,
        anchorUnitId,
        sourceRanges,
        createdAt: new Date().toISOString(),
      };
      await wordNoteStore.save(doc.id, parseId, entry);
      return { note: entry };
    });
    if (outcome.deleted) {
      return res.status(404).json({ error: 'document not found' });
    }
    if (outcome.conflict) {
      return res.status(409).json({ error: 'page parse replaced during save', parseId: outcome.parseId });
    }
    if (outcome.duplicated) {
      return res.status(200).json({ saved: false, duplicated: true, note: outcome.note });
    }
    res.status(201).json({ saved: true, note: outcome.note });
  } catch (err) {
    next(err);
  }
});

// 取回当前页解析绑定的全部保存产物（客户端重开/重连恢复的数据源）：
// 产物按 parseId 读取——页解析被替换后旧产物不再出现（只返回当前解析的产物）。
app.get('/api/documents/:id/pages/:page/word-notes', (req, res) => {
  const doc = library.getDocument(req.params.id);
  if (!doc) return res.status(404).json({ error: 'document not found' });
  const page = resolvePageParam(req, res);
  if (page === null) return;
  // 取回产物 = 客户端活动（会话存续，Issue #6）。
  parseTasks?.touch(doc.id);
  const current = parseStore.getRecord(doc.id, page);
  // 未解析/解析失败/解析进行中：没有可绑定的解析身份，无产物。
  if (!current || current.status !== 'succeeded') {
    return res.json({ page, parseId: null, notes: [] });
  }
  res.json({
    page,
    parseId: current.parseId,
    notes: wordNoteStore.list(doc.id, current.parseId),
  });
});

// 删除保存产物（逐块删除，与 POST 同绑定：文档 + parseId + 产物身份）：
// - 200 { deleted:true, note } 删除成功并落盘（同文件串行链，与保存一致）；
// - 404 产物不存在；409 parseId 与当前页解析不一致；400 非法参数；404 未知文档。
// parseId 支持查询参数兑底（CODING_STANDARDS §7：DELETE 不强依赖请求体）。
app.delete('/api/documents/:id/pages/:page/word-notes/:noteId', async (req, res, next) => {
  try {
    const doc = library.getDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'document not found' });
    const page = resolvePageParam(req, res);
    if (page === null) return;
    parseTasks?.touch(doc.id);

    const noteId = typeof req.params.noteId === 'string' ? req.params.noteId.trim() : '';
    if (!WORD_NOTE_ID_PATTERN.test(noteId)) {
      return res.status(400).json({ error: 'noteId is invalid' });
    }
    const parseId =
      (typeof req.query.parseId === 'string' ? req.query.parseId.trim() : '') ||
      (typeof req.body?.parseId === 'string' ? req.body.parseId.trim() : '');
    if (!parseId) return res.status(400).json({ error: 'parseId is required' });

    // parseId 一致性（与 POST 同语义）：旧解析的删除请求直接拒绝。
    const current = parseStore.getRecord(doc.id, page);
    if (!current || current.status !== 'succeeded') {
      return res
        .status(409)
        .json({ error: 'page parse is not available', parseId: current?.parseId ?? null });
    }
    if (current.parseId !== parseId) {
      return res.status(409).json({ error: 'page parse has been replaced', parseId: current.parseId });
    }

    // 删除与删除标记按文档串行（Issue #11）：已删除文档的在途删除直接 404。
    const outcome = await library.withDocLock(doc.id, async () => {
      if (!library.getDocument(doc.id)) return { deleted: true };
      return { removed: await wordNoteStore.remove(doc.id, parseId, noteId) };
    });
    if (outcome.deleted) {
      return res.status(404).json({ error: 'document not found' });
    }
    if (!outcome.removed) {
      return res.status(404).json({ error: 'word note not found' });
    }
    res.json({ deleted: true, note: outcome.removed });
  } catch (err) {
    next(err);
  }
});

/* ---------------- 个人词典：统一资产模型（Issue #85） ---------------- */

const VOCABULARY_SOURCE = vocabularyDictionary.source;

/**
 * 阅读上下文校验（collect/candidates 共用）：返回归一化的 reading 对象或带
 * status/error 的拒绝原因。校验先于任何落盘（CODING_STANDARDS §3）。
 */
function validateVocabularyReading(raw, doc) {
  const reading = raw ?? {};
  const documentId = typeof reading.documentId === 'string' ? reading.documentId.trim() : '';
  if (!documentId) return { error: 'reading.documentId is required', status: 400 };
  if (!doc || documentId !== doc.id) return { error: 'document not found', status: 404 };
  const page = Number(reading.page);
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    return { error: `reading.page must be an integer in [1, ${doc.pageCount}]`, status: 400 };
  }
  const parseId = typeof reading.parseId === 'string' ? reading.parseId.trim() : '';
  if (!parseId) return { error: 'reading.parseId is required', status: 400 };
  const anchorUnitId = typeof reading.anchorUnitId === 'string' ? reading.anchorUnitId.trim() : '';
  if (!WORD_NOTE_ID_PART_PATTERN.test(anchorUnitId)) {
    return { error: 'reading.anchorUnitId is required', status: 400 };
  }
  const sourceRanges = validateWordNoteSourceRanges(reading.sourceRanges);
  if (sourceRanges === null) return { error: 'reading.sourceRanges is invalid', status: 400 };
  return { reading: { documentId, page, parseId, anchorUnitId, sourceRanges } };
}

/**
 * 解析当前页解析记录并校验 parseId 一致（词汇阅读上下文与页解析绑定：
 * 与译文/产物请求同语义 409）。
 */
function resolveVocabularyPageParse(doc, reading) {
  const current = parseStore.getRecord(doc.id, reading.page);
  if (!current || current.status !== 'succeeded') {
    return { error: 'page parse is not available', status: 409, parseId: current?.parseId ?? null };
  }
  if (current.parseId !== reading.parseId) {
    return { error: 'page parse has been replaced', status: 409, parseId: current.parseId };
  }
  return { parse: current };
}

/** 可选原句内偏移校验：formStart/formEnd 成对出现、非负且不超出原句长度。 */
function validateFormOffsets(body, sentenceLength) {
  const hasStart = body.formStart !== undefined && body.formStart !== null;
  const hasEnd = body.formEnd !== undefined && body.formEnd !== null;
  if (!hasStart && !hasEnd) return { offsets: null };
  if (!hasStart || !hasEnd) return { error: 'formStart and formEnd must be provided together', status: 400 };
  const start = Number(body.formStart);
  const end = Number(body.formEnd);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    end > sentenceLength
  ) {
    return { error: 'formStart/formEnd must be valid offsets within the sentence', status: 400 };
  }
  return { offsets: { formStart: start, formEnd: end } };
}

/**
 * 收录核心（collect 与候选绑定共用）：解析义项引用 → 身份去重复用资产 →
 * 追加阅读记录（重试幂等）。调用方已完成请求级校验；文档串行临界区内复核
 * 文档存在与 parseId 一致（CODING_STANDARDS §4）。
 */
async function collectSense({
  senseRef,
  sentence,
  form,
  offsets,
  reading,
  viaRecommended,
  documentName,
  operationId,
  recommendationId,
}) {
  const resolved = vocabularyDictionary.resolveSense(senseRef.sourceId, senseRef.entryId, senseRef.senseId);
  if (!resolved) {
    return { rejected: true, status: 400, error: 'vocabulary sense reference does not exist' };
  }
  const outcome = await library.withDocLock(reading.documentId, async () => {
    if (!library.getDocument(reading.documentId)) {
      return { rejected: true, status: 404, error: 'document not found' };
    }
    const latest = parseStore.getRecord(reading.documentId, reading.page);
    if (!latest || latest.status !== 'succeeded' || latest.parseId !== reading.parseId) {
      return {
        rejected: true,
        status: 409,
        error:
          latest && latest.status === 'succeeded'
            ? 'page parse has been replaced'
            : 'page parse is not available',
        parseId: latest?.parseId ?? null,
      };
    }
    const now = new Date().toISOString();
    const identity = assetIdentity(senseRef.sourceId, senseRef.entryId, senseRef.senseId);
    let asset = vocabularyStore.findAsset(identity);
    const created = !asset;
    if (!asset) {
      asset = vocabularyStore.createAsset({
        identity,
        source: VOCABULARY_SOURCE,
        entry: resolved.entry,
        sense: resolved.sense,
      });
    }
    const { duplicated } = vocabularyStore.appendReading(asset, {
      operationId,
      sentence,
      form: form ?? null,
      formStart: offsets?.formStart ?? null,
      formEnd: offsets?.formEnd ?? null,
      documentId: reading.documentId,
      documentName,
      page: reading.page,
      parseId: reading.parseId,
      anchorUnitId: reading.anchorUnitId,
      sourceRanges: reading.sourceRanges,
      capturedAt: now,
    });
    if (!duplicated && viaRecommended)
      vocabularyStore.linkRecommendation(recommendationId, { assetId: asset.id });
    if (!duplicated)
      await vocabularyStore.recordEvent({
        type: 'collected',
        assetId: asset.id,
        detail: {
          headword: asset.headword,
          senseId: asset.senseId,
          viaRecommended: viaRecommended === true,
          documentId: reading.documentId,
          page: reading.page,
        },
      });
    return { asset, created, readingDuplicated: duplicated };
  });
  return outcome;
}

// 收录（Issue #85）：用户确认义项后写入学习资产。
// - 201 新资产落盘；200 复用已有资产（同义项再次收录）；阅读记录按语境身份去重
//   （网络重试幂等）；非法模型引用 400 零写入；404 未知文档；409 parseId 不一致。
app.post('/api/vocabulary/collect', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    if (
      body.operationId !== undefined &&
      (typeof body.operationId !== 'string' || !body.operationId.trim() || body.operationId.length > 128)
    )
      return res.status(400).json({ error: 'operationId is invalid' });
    const senseRef = body.senseRef ?? {};
    if (
      typeof senseRef.sourceId !== 'string' ||
      !senseRef.sourceId.trim() ||
      typeof senseRef.entryId !== 'string' ||
      !senseRef.entryId.trim() ||
      typeof senseRef.senseId !== 'string' ||
      !senseRef.senseId.trim()
    ) {
      return res.status(400).json({ error: 'senseRef.sourceId/entryId/senseId are required' });
    }
    const sentence = typeof body.sentence === 'string' ? body.sentence.trim() : '';
    if (!sentence) return res.status(400).json({ error: 'sentence is required' });
    if (sentence.length > MAX_VOCAB_SENTENCE_LENGTH) {
      return res.status(400).json({ error: `sentence exceeds ${MAX_VOCAB_SENTENCE_LENGTH} characters` });
    }
    const form =
      typeof body.form === 'string' && body.form.trim()
        ? body.form.trim().slice(0, MAX_VOCAB_FORM_LENGTH)
        : null;
    const offsets = validateFormOffsets(body, sentence.length);
    if (offsets.error) return res.status(offsets.status).json({ error: offsets.error });
    const doc = library.getDocument(
      typeof body.reading?.documentId === 'string' ? body.reading.documentId : '',
    );
    const readingCheck = validateVocabularyReading(body.reading, doc);
    if (readingCheck.error) return res.status(readingCheck.status).json({ error: readingCheck.error });
    const parseCheck = resolveVocabularyPageParse(doc, readingCheck.reading);
    if (parseCheck.error) {
      return res
        .status(parseCheck.status)
        .json({ error: parseCheck.error, parseId: parseCheck.parseId ?? null });
    }
    const outcome = await collectSense({
      senseRef,
      sentence,
      form,
      offsets: offsets.offsets,
      reading: readingCheck.reading,
      viaRecommended: body.viaRecommended === true,
      documentName: doc.name,
      operationId: body.operationId,
      recommendationId: body.recommendationId,
    });
    if (outcome.rejected) {
      return res.status(outcome.status).json({ error: outcome.error, parseId: outcome.parseId ?? null });
    }
    res.status(outcome.created ? 201 : 200).json({
      created: outcome.created,
      readingDuplicated: outcome.readingDuplicated,
      asset: outcome.asset,
    });
  } catch (err) {
    next(err);
  }
});

// 保留待匹配候选（Issue #85）：尚未找到词典依据、由用户主动保留的表达及语境。
// 候选有自身身份（归一化表达文本）；同一表达再次保留复用候选并追加阅读记录
//（重试幂等）；取得词典依据并选定义项后经 bind 转正为资产。
app.post('/api/vocabulary/candidates', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    if (
      body.operationId !== undefined &&
      (typeof body.operationId !== 'string' || !body.operationId.trim() || body.operationId.length > 128)
    )
      return res.status(400).json({ error: 'operationId is invalid' });
    const expression = typeof body.expression === 'string' ? body.expression.trim() : '';
    if (!expression) return res.status(400).json({ error: 'expression is required' });
    if (expression.length > MAX_VOCAB_EXPRESSION_LENGTH) {
      return res.status(400).json({ error: `expression exceeds ${MAX_VOCAB_EXPRESSION_LENGTH} characters` });
    }
    const expressionKey = normalizeLookupKey(expression);
    if (!expressionKey) return res.status(400).json({ error: 'expression is required' });
    const sentence = typeof body.sentence === 'string' ? body.sentence.trim() : '';
    if (!sentence) return res.status(400).json({ error: 'sentence is required' });
    if (sentence.length > MAX_VOCAB_SENTENCE_LENGTH) {
      return res.status(400).json({ error: `sentence exceeds ${MAX_VOCAB_SENTENCE_LENGTH} characters` });
    }
    const doc = library.getDocument(
      typeof body.reading?.documentId === 'string' ? body.reading.documentId : '',
    );
    const readingCheck = validateVocabularyReading(body.reading, doc);
    if (readingCheck.error) return res.status(readingCheck.status).json({ error: readingCheck.error });
    const parseCheck = resolveVocabularyPageParse(doc, readingCheck.reading);
    if (parseCheck.error) {
      return res
        .status(parseCheck.status)
        .json({ error: parseCheck.error, parseId: parseCheck.parseId ?? null });
    }
    const outcome = await library.withDocLock(readingCheck.reading.documentId, async () => {
      if (!library.getDocument(readingCheck.reading.documentId)) {
        return { rejected: true, status: 404, error: 'document not found' };
      }
      const latest = parseStore.getRecord(readingCheck.reading.documentId, readingCheck.reading.page);
      if (!latest || latest.status !== 'succeeded' || latest.parseId !== readingCheck.reading.parseId) {
        return { rejected: true, status: 409, error: 'page parse has been replaced' };
      }
      const now = new Date().toISOString();
      const readingSnapshot = {
        operationId: body.operationId,
        sentence,
        form: typeof body.form === 'string' ? body.form.trim().slice(0, MAX_VOCAB_FORM_LENGTH) || null : null,
        formStart: null,
        formEnd: null,
        documentId: readingCheck.reading.documentId,
        documentName: doc.name,
        page: readingCheck.reading.page,
        parseId: readingCheck.reading.parseId,
        anchorUnitId: readingCheck.reading.anchorUnitId,
        sourceRanges: readingCheck.reading.sourceRanges,
        capturedAt: now,
      };
      let candidate = vocabularyStore.findCandidateByKey(expressionKey, readingSnapshot);
      const created = !candidate;
      if (!candidate) candidate = vocabularyStore.createCandidate({ expression, expressionKey });
      const { duplicated } = vocabularyStore.appendReading(candidate, readingSnapshot);
      if (!duplicated)
        vocabularyStore.linkRecommendation(body.recommendationId, { candidateId: candidate.id });
      if (!duplicated)
        await vocabularyStore.recordEvent({
          type: 'candidate-kept',
          candidateId: candidate.id,
          detail: {
            expression,
            documentId: readingCheck.reading.documentId,
            page: readingCheck.reading.page,
          },
        });
      return { candidate, created, readingDuplicated: duplicated };
    });
    if (outcome.rejected) {
      return res.status(outcome.status).json({ error: outcome.error });
    }
    res.status(outcome.created ? 201 : 200).json({
      created: outcome.created,
      readingDuplicated: outcome.readingDuplicated,
      candidate: outcome.candidate,
    });
  } catch (err) {
    next(err);
  }
});

// 候选列表（status = all | pending | bound；默认 all；按最近收录排序）。
app.get('/api/vocabulary/candidates', (req, res) => {
  const status = ['all', 'pending', 'bound'].includes(req.query.status) ? req.query.status : 'all';
  res.json({ source: VOCABULARY_SOURCE, candidates: vocabularyStore.listCandidates({ status }) });
});

// 候选绑定转正（Issue #85）：取得词典依据并选定义项后，绑定正式资产并保留原
// 阅读语境（候选阅读记录迁移到资产，按阅读身份去重）；候选保留 bound 状态与
// 资产引用可追溯。
app.post('/api/vocabulary/candidates/:id/bind', async (req, res, next) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const candidate = vocabularyStore.getCandidate(id);
    if (!candidate) return res.status(404).json({ error: 'candidate not found' });
    if (candidate.status !== 'pending') {
      return res
        .status(409)
        .json({ error: 'candidate is already bound', boundAssetId: candidate.boundAssetId });
    }
    const body = req.body ?? {};
    if (
      body.operationId !== undefined &&
      (typeof body.operationId !== 'string' || !body.operationId.trim() || body.operationId.length > 128)
    )
      return res.status(400).json({ error: 'operationId is invalid' });
    const senseRef = body.senseRef ?? {};
    if (
      typeof senseRef.sourceId !== 'string' ||
      !senseRef.sourceId.trim() ||
      typeof senseRef.entryId !== 'string' ||
      !senseRef.entryId.trim() ||
      typeof senseRef.senseId !== 'string' ||
      !senseRef.senseId.trim()
    ) {
      return res.status(400).json({ error: 'senseRef.sourceId/entryId/senseId are required' });
    }
    // 绑定写入按文档串行（迁移的阅读记录与删除标记互斥）：候选可能跨文档，取
    // 最近阅读出处文档作为串行域。
    const lastReading = candidate.readings[candidate.readings.length - 1] ?? null;
    const lockDocId = lastReading?.documentId ?? null;
    const outcome = await library.withDocLock(lockDocId ?? '__none__', async () => {
      const latestCandidate = vocabularyStore.getCandidate(id);
      if (!latestCandidate || latestCandidate.status !== 'pending') {
        return { rejected: true, status: 409, error: 'candidate is already bound' };
      }
      const resolved = vocabularyDictionary.resolveSense(
        senseRef.sourceId,
        senseRef.entryId,
        senseRef.senseId,
      );
      if (!resolved) {
        return { rejected: true, status: 400, error: 'vocabulary sense reference does not exist' };
      }
      const now = new Date().toISOString();
      const identity = assetIdentity(senseRef.sourceId, senseRef.entryId, senseRef.senseId);
      let asset = vocabularyStore.findAsset(identity);
      const created = !asset;
      if (!asset) {
        asset = vocabularyStore.createAsset({
          identity,
          source: VOCABULARY_SOURCE,
          entry: resolved.entry,
          sense: resolved.sense,
        });
      }
      // 原阅读语境迁移到资产（按阅读身份去重：已在资产的记录不重复）。
      for (const reading of latestCandidate.readings) {
        const exists = asset.readings.some((item) => item.id === reading.id);
        if (!exists) {
          asset.readings.push(reading);
        }
      }
      asset.updatedAt = now;
      vocabularyStore.bindCandidate(latestCandidate, asset.id);
      await vocabularyStore.recordEvent({
        type: 'candidate-bound',
        candidateId: latestCandidate.id,
        assetId: asset.id,
        detail: { headword: asset.headword, senseId: asset.senseId, expression: latestCandidate.expression },
      });
      return { asset, created, candidate: latestCandidate };
    });
    if (outcome.rejected) {
      return res.status(outcome.status).json({ error: outcome.error });
    }
    res.json({ created: outcome.created, asset: outcome.asset, candidate: outcome.candidate });
  } catch (err) {
    next(err);
  }
});

// 删除候选（不修改来源词典；与删除资产同语义）。
app.delete('/api/vocabulary/candidates/:id', async (req, res, next) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const candidate = vocabularyStore.getCandidate(id);
    if (!candidate) return res.status(404).json({ error: 'candidate not found' });
    vocabularyStore.deleteCandidate(id);
    await vocabularyStore.recordEvent({
      type: 'candidate-deleted',
      candidateId: id,
      detail: { expression: candidate.expression, status: candidate.status },
    });
    res.json({ deleted: true, id });
  } catch (err) {
    next(err);
  }
});

// 个人词典服务信息（不含密钥/上游地址）：LLM 可用性 + 模拟来源词典元数据。
app.get('/api/vocabulary/service', (req, res) => {
  res.json({
    configured: vocabularyTranslator.configured,
    model: MINIMAX_MODEL,
    source: VOCABULARY_SOURCE,
  });
});

// 两阶段词汇发现（Issue #85）：LLM 发现表达 → 程序查询 mock 词典候选义项 →
// LLM 只选择候选义项或返回无法匹配 → 程序严格校验引用是否真实存在。
// 引用存在不等于语义选择正确（用户可改选）；响应携带已收录资产 id 供界面展示
// 收录状态。LLM 未配置 503；故障/异常结构化返回 502（不伪造词典依据）；
// 词典未命中不是错误（item.status = not-in-dictionary）。
app.post('/api/vocabulary/discover', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const mode = body.mode === 'lookup' || body.mode === 'selection' ? body.mode : null;
    if (!mode) return res.status(400).json({ error: 'mode must be "lookup" or "selection"' });
    const seed = typeof body.seed === 'string' ? body.seed.trim().slice(0, MAX_WORD_CONTEXT_LENGTH) : '';
    const context =
      typeof body.context === 'string' ? body.context.trim().slice(0, MAX_WORD_CONTEXT_LENGTH) : '';
    if (!seed) return res.status(400).json({ error: 'seed is required' });
    if (!context) return res.status(400).json({ error: 'context is required' });
    // 文档上下文可选（个人词典页候选匹配无解析上下文）；提供时三者必须同时有效
    // 且针对当前页解析（与译文/产物请求同语义 409）。
    const hasDocContext =
      body.documentId !== undefined || body.page !== undefined || body.parseId !== undefined;
    if (hasDocContext) {
      const documentId = typeof body.documentId === 'string' ? body.documentId.trim() : '';
      const page = Number(body.page);
      const parseId = typeof body.parseId === 'string' ? body.parseId.trim() : '';
      if (!documentId || !Number.isInteger(page) || page < 1 || !parseId) {
        return res.status(400).json({ error: 'documentId, page and parseId must be provided together' });
      }
      const doc = library.getDocument(documentId);
      if (!doc) return res.status(404).json({ error: 'document not found' });
      if (page > doc.pageCount) {
        return res.status(400).json({ error: `page must be an integer in [1, ${doc.pageCount}]` });
      }
      parseTasks?.touch(documentId);
      const parseCheck = resolveVocabularyPageParse(doc, { documentId, page, parseId });
      if (parseCheck.error) {
        return res
          .status(parseCheck.status)
          .json({ error: parseCheck.error, parseId: parseCheck.parseId ?? null });
      }
    }
    if (!vocabularyTranslator.configured) {
      return res.status(503).json({ error: 'translation service not configured' });
    }

    // 阶段一：LLM 发现表达（只负责发现；候选义项由程序查询来源词典提供）。
    let discovered;
    try {
      discovered = await vocabularyTranslator.discoverExpressions({ seed, context });
    } catch (err) {
      if (!(err instanceof MinimaxServiceError)) throw err;
      return res.status(502).json({ error: `expression discovery failed: ${err.message}` });
    }

    // 程序查询 mock 词典（归一化去重；未命中不是错误，不伪造词典依据）。
    const seen = new Set();
    const items = [];
    const matchedItems = [];
    const seedHit = mode === 'lookup' ? vocabularyDictionary.lookup(seed) : null;
    const expressions = seedHit
      ? [{ expression: seedHit.entry.headword, form: seed }, ...discovered.expressions]
      : discovered.expressions;
    for (const found of expressions) {
      const hit = vocabularyDictionary.lookup(found.expression);
      const key = normalizeLookupKey(hit?.entry.headword ?? found.expression);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!hit) {
        items.push({
          expression: found.expression,
          form: found.form,
          matched: false,
          status: 'not-in-dictionary',
          recommendedSenseId: null,
          matchedSense: null,
          collectedAssetId: null,
        });
        continue;
      }
      const item = {
        expression: hit.entry.headword,
        form: found.form,
        matched: true,
        status: 'no-sense-match',
        entry: {
          entryId: hit.entry.entryId,
          headword: hit.entry.headword,
          type: hit.entry.type ?? null,
          senses: hit.entry.senses,
        },
        recommendedSenseId: null,
        matchedSense: null,
        collectedAssetId: null,
        collectedAssetIds: Object.fromEntries(
          hit.entry.senses.map((sense) => [
            sense.senseId,
            vocabularyStore.findAsset(assetIdentity(VOCABULARY_SOURCE.id, hit.entry.entryId, sense.senseId))
              ?.id ?? null,
          ]),
        ),
      };
      items.push(item);
      matchedItems.push(item);
    }

    // 阶段二：LLM 从候选义项中选择（或无法匹配）；程序严格校验引用。
    if (matchedItems.length > 0) {
      let selection;
      try {
        selection = await vocabularyTranslator.selectSenses({
          context,
          candidates: matchedItems.map((item) => ({
            expression: item.expression,
            senses: item.entry.senses.map((s) => ({ senseId: s.senseId, definition: s.definition ?? '' })),
          })),
        });
      } catch (err) {
        if (!(err instanceof MinimaxServiceError)) throw err;
        return res.status(502).json({ error: `sense selection failed: ${err.message}` });
      }
      for (const item of matchedItems) {
        const pick = selection.selections.find((s) => s.expression === item.expression) ?? null;
        const senseId = pick?.senseId ?? null;
        const valid = senseId ? item.entry.senses.some((s) => s.senseId === senseId) : false;
        if (valid) {
          item.recommendedSenseId = senseId;
          item.status = 'matched';
          item.matchedSense = item.entry.senses.find((s) => s.senseId === senseId);
          const identity = assetIdentity(VOCABULARY_SOURCE.id, item.entry.entryId, senseId);
          item.collectedAssetId = vocabularyStore.findAsset(identity)?.id ?? null;
        }
      }
    }

    // 行为记录：实际发生的主动查询（已匹配行为在收录时另记关联资产）。
    await vocabularyStore.recordEvent({
      type: 'discover',
      detail: {
        mode,
        seed: seed.slice(0, 80),
        itemCount: items.length,
        matchedCount: items.filter((item) => item.status === 'matched').length,
      },
    });
    res.json({ source: VOCABULARY_SOURCE, model: MINIMAX_MODEL, items });
  } catch (err) {
    next(err);
  }
});

// 阅读器确认推荐实际展示后记录，不将未展示的模型响应视为展示。
app.post('/api/vocabulary/events/shown', async (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    for (const item of items.slice(0, 4)) {
      if (typeof item?.expression !== 'string' || !item.expression.trim()) continue;
      const asset = typeof item.assetId === 'string' ? vocabularyStore.getAsset(item.assetId) : null;
      await vocabularyStore.recordEvent({
        type: 'recommendation-shown',
        id: typeof item.id === 'string' && /^[0-9a-f-]{36}$/i.test(item.id) ? item.id : undefined,
        assetId: asset?.id ?? null,
        detail: { expression: item.expression.slice(0, MAX_VOCAB_EXPRESSION_LENGTH) },
      });
    }
    res.json({ recorded: true });
  } catch (err) {
    next(err);
  }
});
// 行为记录列表（最近优先；limit 默认 50，供后续阶段评估推荐必要性）。
app.get('/api/vocabulary/events', (req, res) => {
  const limitRaw = Number(req.query.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 && limitRaw <= MAX_VOCAB_EVENTS ? limitRaw : 50;
  res.json({ events: vocabularyStore.recentEvents(limit) });
});

// 资产列表（搜索 q：词条/释义/翻译/原句；按最近收录排序）。
app.get('/api/vocabulary/assets', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  res.json({ source: VOCABULARY_SOURCE, assets: vocabularyStore.listAssets({ q }) });
});

// 资产详情：完整义项快照 + 全部阅读记录（含逐条定位有效性）+ 关联行为记录。
app.get('/api/vocabulary/assets/:id', (req, res) => {
  const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  const asset = vocabularyStore.getAsset(id);
  if (!asset) return res.status(404).json({ error: 'asset not found' });
  const readings = asset.readings.map((reading) => ({
    ...reading,
    location: readingLocation(reading, { library, parseStore }),
  }));
  res.json({ asset: { ...asset, readings }, events: vocabularyStore.eventsFor({ assetId: asset.id }) });
});

// 删除收录项（用户主动，不修改来源词典或原文旁的已保存成果）：
app.delete('/api/vocabulary/assets/:id', async (req, res, next) => {
  try {
    const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
    const asset = vocabularyStore.getAsset(id);
    if (!asset) return res.status(404).json({ error: 'asset not found' });
    vocabularyStore.deleteAsset(id);
    await vocabularyStore.recordEvent({
      type: 'asset-deleted',
      assetId: id,
      detail: { headword: asset.headword },
    });
    res.json({ deleted: true, id });
  } catch (err) {
    next(err);
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'not found' });
});

// 错误处理。
app.use('/api', (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof InvalidPdfError) {
    return res.status(400).json({ error: err.message });
  }
  if (err instanceof BundleError) {
    const payload = { error: err.message };
    if (err.code) payload.code = err.code;
    return res.status(err.status ?? 400).json(payload);
  }
  // 文档不存在（含删除竞态中的 setProgress/删除标记先行后的写入拒绝）：404。
  if (err.status === 404) {
    return res.status(404).json({ error: err.message });
  }
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
    return res.status(err.statusCode ?? 400).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

const server = app.listen(config.port, config.host, () => {
  const addr = server.address();
  const host = addr.address === '::' ? '127.0.0.1' : addr.address;
  console.log(`Readeva service listening on http://${host}:${addr.port}`);
  console.log(`Readeva data dir: ${library.dataDir}`);
  console.log(`Readeva docling service: ${doclingAdapter ? config.doclingUrl : 'not configured'}`);
  console.log(`Readeva dictionary dir: ${config.ecdictDir}`);
  console.log(
    `Readeva translation service: ${minimaxTranslator.configured ? MINIMAX_MODEL : 'not configured (set MINIMAX_API_KEY)'}`,
  );
});

server.on('error', (err) => {
  console.error(`service error: ${err.code ?? ''} ${err.message}`);
  process.exit(1);
});
