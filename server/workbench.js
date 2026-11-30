import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { InvalidPdfError } from './library.js';
import { CONVERT_OPTIONS, extractPage } from './docling.js';
import {
  fallbackEffectiveConfig,
  buildEffectiveConfig,
  normalizeCatalog,
  validateConfig,
} from './workbench-catalog.js';

/**
 * Docling 解析实验台（Issue #30，父规格 #29）：独立于阅读器的单页解析实验能力。
 *
 * 与阅读器成果的结构性隔离（审查收口）：
 * - 实验文件保存在独立 tmp 目录（默认 <项目>/tmp/workbench/uploads/，
 *   可用 READEVA_WORKBENCH_DIR 覆盖），**不进入书库**（不写 documents.json、
 *   不写 library/，内容寻址身份独立命名空间）；
 * - 实验结果保存在**内存 run 记录**（runId → 页码 + 配置快照 + 结果 + 耗时），
 *   **不写 parses/<docId>/**——那是正式阅读器的页解析成果存储；
 * - 运行身份绑定提交时的文档与页：翻页不会把返回结果归属到其他页。
 *
 * 快照保存/恢复（#29 用户故事 29–40）属后续 Issue，本模块不落盘实验结果。
 */

export class WorkbenchError extends Error {
  constructor(message, { status = 400, code } = {}) {
    super(message);
    this.name = 'WorkbenchError';
    this.status = status;
    this.code = code;
  }
}

/**
 * 默认实验配置基线（#29 决策：适配层接受每次实验的配置快照并回显实际生效配置）。
 * Issue #31 起运行配置由运行服务配置目录（/config-catalog）校验并补齐默认值；
 * 本常量保留为目录不可用时的兑底快照同源引用（见 workbench-catalog.js）。
 */
export const DEFAULT_EXPERIMENT_CONFIG = { ...CONVERT_OPTIONS };

/** 与书库导入同口径的上传文件名处理（x-filename 头 → 安全文件名）。 */
function sanitizeUploadName(rawHeader, fallback = 'experiment.pdf') {
  let name = fallback;
  if (rawHeader) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawHeader);
    } catch {
      // 非法编码（与书库导入同口径：客户端错误返回 400 而非 500）。
      throw new WorkbenchError('invalid x-filename header encoding', { status: 400 });
    }
    const basename = path.basename(decoded.replace(/[\\/]+/g, '_')).trim();
    if (basename) {
      name = basename;
      if (!/\.pdf$/i.test(name)) name += '.pdf';
      name = name.slice(0, 200);
    }
  }
  return name;
}

/**
 * 实验文件存储：本地 PDF 副本保存在独立 tmp 目录，按内容身份（SHA-256）寻址。
 * 注册表在内存（服务重启后实验会话结束，tmp 文件由使用者清理；快照级持久化
 * 与当页副本属 #29 后续 Issue，不在 #30 范围）。
 */
export class WorkbenchStore {
  constructor({ root }) {
    this.root = path.resolve(root);
    this.uploadsDir = path.join(this.root, 'uploads');
    fsSync.mkdirSync(this.uploadsDir, { recursive: true });
    /** sha256 → { id, name, pageCount, sizeBytes, sha256, uploadedAt, filePath } */
    this.documents = new Map();
  }

  /** 上传本地 PDF：校验为可解析 PDF 后写入 tmp 副本（同内容幂等，不重复写盘）。 */
  async importDocument(bytes, rawName) {
    if (!bytes || bytes.length === 0) {
      throw new InvalidPdfError('empty upload');
    }
    // PDF 魔数与书库同口径：非 PDF 直接 400。
    if (bytes.length < 5 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new InvalidPdfError('not a PDF file');
    }
    let pageCount;
    try {
      const pdf = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
      pageCount = pdf.getPageCount();
    } catch (err) {
      throw new InvalidPdfError(`unparsable PDF: ${err.message}`);
    }
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw new InvalidPdfError('PDF has no pages');
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const existing = this.documents.get(sha256);
    if (existing) {
      return { document: { ...this.publicView(existing) }, created: false };
    }
    const filePath = path.join(this.uploadsDir, `${sha256}.pdf`);
    await fs.writeFile(filePath, bytes);
    const doc = {
      id: sha256,
      name: sanitizeUploadName(rawName),
      pageCount,
      sizeBytes: bytes.length,
      sha256,
      uploadedAt: new Date().toISOString(),
      filePath,
    };
    this.documents.set(sha256, doc);
    return { document: { ...this.publicView(doc) }, created: true };
  }

  publicView(doc) {
    return {
      id: doc.id,
      name: doc.name,
      pageCount: doc.pageCount,
      sizeBytes: doc.sizeBytes,
      sha256: doc.sha256,
      uploadedAt: doc.uploadedAt,
    };
  }

  getDocument(id) {
    return this.documents.get(id) ?? null;
  }

  /** 读取实验文件字节流（运行时抽取单页用）；注册表或文件缺失均视为文档不存在。 */
  async readDocument(id) {
    const doc = this.documents.get(id);
    if (!doc) {
      throw new WorkbenchError('workbench document not found', { status: 404 });
    }
    try {
      return await fs.readFile(doc.filePath);
    } catch {
      throw new WorkbenchError('workbench document file missing', { status: 404 });
    }
  }
}

/**
 * 实验运行管理：**一次只运行一个实验**（全局串行，运行中拒绝新请求 409）。
 *
 * - 运行身份在创建时固定：{ workbench 文档, 页码, 实际生效配置 }，执行期间不变；
 *   返回结果只归属到该页（结果负载携带 page，客户端据此渲染）；
 * - 状态机：running → succeeded | failed（含失败原因与耗时 durationMs）；
 *   失败不占用任何持久成果，可直接再次运行；
 * - 执行链路复用既有解析能力：extractPage 抽取单页字节流 → DoclingAdapter
 *   （docling-serve 兼容线协议，携带配置快照）→ 规范化（内容块 + 底层文字单元）。
 *
 * 配置快照（Issue #31，父规格 #29 决策）：运行创建时按**运行服务实际 Docling
 * 版本**的配置目录（/config-catalog）校验并补齐全部默认值，得到「实际生效配置」
 * 固定在 run 记录中；运行期间的编辑不影响已开始的运行，只影响下一次运行。
 * 快照持久保存/恢复/标签/差异比较属 WorkbenchSnapshotStore（workbench-snapshots.js）。
 */
export class WorkbenchRunManager {
  constructor({ store, adapter, catalogProvider = null, extractPageImpl = extractPage } = {}) {
    this.store = store;
    this.adapter = adapter;
    // 配置目录提供者（Issue #31）：返回运行服务的 /config-catalog 载荷；
    // 不可用（未提供/服务不可达/旧版服务）时运行退回基线快照（fallbackEffectiveConfig）。
    this.catalogProvider = catalogProvider;
    this.extractPage = extractPageImpl;
    /** runId → run 记录（内存；快照持久化在 WorkbenchSnapshotStore）。 */
    this.runs = new Map();
    /** 当前运行中的 runId（一次只运行一个实验）。 */
    this.activeRunId = null;
    /** 串行执行链：同一时刻至多一个实验在执行。 */
    this.chain = Promise.resolve();
  }

  /** 创建并启动一次实验；页码与实际生效配置在创建时固定（Issue #31）。 */
  async createRun({ documentId, page, config } = {}) {
    const doc = this.store.getDocument(documentId);
    if (!doc) {
      throw new WorkbenchError('workbench document not found', { status: 404 });
    }
    if (!this.adapter) {
      throw new WorkbenchError('docling service not configured', { status: 503 });
    }
    const pageNo = Math.floor(Number(page));
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > doc.pageCount) {
      throw new WorkbenchError(`page must be an integer in [1, ${doc.pageCount}]`, { status: 400 });
    }
    if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config))) {
      const err = new WorkbenchError('config must be a JSON object', { status: 400, code: 'invalid-config' });
      err.details = [{ key: null, error: 'not-object', message: '配置必须是一个 JSON 对象（键值对）' }];
      throw err;
    }
    if (this.activeRunId) {
      const err = new WorkbenchError('another run is in progress', { status: 409, code: 'run-in-progress' });
      err.activeRunId = this.activeRunId;
      throw err;
    }

    // 校验 + 补齐默认值 → 实际生效配置（Issue #31 验收 4；校验失败不占运行槽位：
    // 先取目录再占槽）。目录不可用时退回 #30 的基线浅合并（不低于既有能力）。
    let effective;
    const submittedConfig = typeof config === 'object' && config !== null ? { ...config } : {};
    if (this.catalogProvider) {
      const catalog = await this.catalogProvider().catch(() => null);
      const normalized = catalog?.ok ? normalizeCatalog(catalog.payload) : null;
      if (normalized) {
        const { ok, errors } = validateConfig(submittedConfig, normalized.fields);
        if (!ok) {
          const err = new WorkbenchError(
            `配置校验失败：${errors[0].message}${errors.length > 1 ? `（共 ${errors.length} 处问题）` : ''}`,
            { status: 400, code: 'invalid-config' },
          );
          err.details = errors;
          throw err;
        }
        effective = buildEffectiveConfig(submittedConfig, normalized.fields);
      } else {
        effective = fallbackEffectiveConfig(submittedConfig);
      }
    } else {
      effective = fallbackEffectiveConfig(submittedConfig);
    }

    const runId = `run-${crypto.randomBytes(6).toString('hex')}`;
    const record = {
      runId,
      documentId,
      documentName: doc.name,
      documentPageCount: doc.pageCount,
      // 运行绑定提交时的页面与生效配置：此后翻页/编辑不影响该记录的归属。
      page: pageNo,
      status: 'running',
      config: effective,
      submittedAt: new Date().toISOString(),
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: null,
      error: null,
      parseId: null,
      blocks: null,
      textUnits: null,
      errors: [],
      pageContentSha256: null,
    };
    this.runs.set(runId, record);
    this.activeRunId = runId;
    // 后台串行执行；失败原因记录在 run 记录中（不抛出）。
    this.chain = this.chain.then(() => this.executeRun(record)).catch(() => {});
    return record;
  }

  /** 执行一次实验：抽取当页字节流 → 提交解析（携带配置快照）→ 规范化结果。 */
  async executeRun(record) {
    try {
      const bytes = await this.store.readDocument(record.documentId);
      const { bytes: pageBytes } = await this.extractPage(bytes, record.page);
      const result = await this.adapter.parsePage(pageBytes, {
        filename: `page-${record.page}.pdf`,
        pageNo: record.page,
        options: record.config,
      });
      record.blocks = result.blocks;
      record.textUnits = Array.isArray(result.textUnits) ? result.textUnits : [];
      record.parseId = result.parseId;
      record.errors = result.errors ?? [];
      record.pageContentSha256 = crypto.createHash('sha256').update(pageBytes).digest('hex');
      record.status = 'succeeded';
    } catch (err) {
      record.status = 'failed';
      record.error = err?.message ?? String(err);
    } finally {
      record.finishedAt = new Date().toISOString();
      record.durationMs = Date.now() - record.startedAt;
      if (this.activeRunId === record.runId) this.activeRunId = null;
    }
  }

  /** 轻量状态负载（不含结果块，供轮询）。 */
  statusOf(runId) {
    const run = this.runs.get(runId);
    if (!run) {
      throw new WorkbenchError('workbench run not found', { status: 404 });
    }
    return {
      run: {
        runId: run.runId,
        documentId: run.documentId,
        page: run.page,
        status: run.status,
        submittedAt: run.submittedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs,
        ...(run.status === 'failed' ? { error: run.error } : {}),
      },
    };
  }

  /** 结果负载：仅成功后可得（归属信息 page/documentId/config 一并回显）。 */
  resultOf(runId) {
    const run = this.runs.get(runId);
    if (!run) {
      throw new WorkbenchError('workbench run not found', { status: 404 });
    }
    if (run.status !== 'succeeded') {
      throw new WorkbenchError('workbench run result not available', { status: 404 });
    }
    return {
      run: {
        runId: run.runId,
        documentId: run.documentId,
        documentName: run.documentName,
        page: run.page,
        status: run.status,
        config: run.config,
        submittedAt: run.submittedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs,
        parseId: run.parseId,
        errors: run.errors,
        pageContentSha256: run.pageContentSha256,
        blocks: run.blocks,
        textUnits: run.textUnits,
      },
    };
  }
}
