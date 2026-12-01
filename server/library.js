import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { readJson, writeFileAtomic, removePath } from './fs-utils.js';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;

export class InvalidPdfError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidPdfError';
  }
}

function clampProgress({ page, zoom }, pageCount) {
  let p = Number(page);
  if (!Number.isFinite(p)) p = 1;
  p = Math.floor(p);
  const max = Number.isFinite(pageCount) && pageCount >= 1 ? pageCount : Math.max(p, 1);
  p = Math.min(Math.max(p, 1), max);

  let z = Number(zoom);
  if (!Number.isFinite(z)) z = 1;
  z = Math.min(Math.max(z, MIN_ZOOM), MAX_ZOOM);
  z = Math.round(z * 1000) / 1000;

  return { page: p, zoom: z };
}

/**
 * 书库：管理 PDF 副本、文档内容身份与阅读位置。
 *
 * - 文档身份 = 文件内容 SHA-256 摘要（文档名不作为身份依据，同内容不会重复入库）。
 * - PDF 副本按内容寻址保存为 `library/<sha256>.pdf`。
 * - 阅读位置按文档保存为 `progress/<sha256>.json`，变化后立即持久化。
 */
export class Library {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.pdfDir = path.join(this.dataDir, 'library');
    this.progressDir = path.join(this.dataDir, 'progress');
    this.documentsFile = path.join(this.dataDir, 'documents.json');
    fs.mkdirSync(this.pdfDir, { recursive: true });
    fs.mkdirSync(this.progressDir, { recursive: true });
    this.documents = readJson(this.documentsFile, {});
    // 单进程内串行化导入，避免并发导入同一内容的检查-写入竞态。
    this.importChain = Promise.resolve();
    // documents.json 写链（全局串行）：运行时以内存 documents 为唯一真源，链尾
    // 写入取当前全量状态落盘——导入/进度/删除（Issue #11）的交错写入不会相互
    // 覆盖出旧清单（交错写回不会复活已删除条目）。
    this.documentsChain = Promise.resolve();
    // 每文档写入锁（Issue #11 删除联动）：文档删除的「标记先行」步骤与运行中
    // 任务的成果写入（解析/译文/阅读位置）按文档串行，消除竞态窗口（见下）。
    this.docLocks = new Map();
  }

  /**
   * documents.json 原子写回（全局串行链）：写入任务执行时才序列化当前内存
   * 全量状态，链尾写入落盘即最新清单。
   */
  persistDocuments() {
    const next = this.documentsChain.then(() =>
      writeFileAtomic(this.documentsFile, JSON.stringify(this.documents, null, 2)),
    );
    this.documentsChain = next.catch(() => {});
    return next;
  }

  /**
   * 按文档串行执行写入临界区（Issue #11 删除联动）：删除的「标记先行」步骤与
   * 运行中任务的成果写入共用同一把按文档锁——标记落盘前在途写入先完成（随后
   * 随成果目录移除清掉），标记落盘后的写入由临界区内的存在性检查丢弃，消除
   * 「检查通过 → 删除标记落盘 → 结果仍写入」的竞态窗口（与 #6 到期处置、
   * #9 替换语义一致地收口竞态）。
   */
  withDocLock(id, fn) {
    const chain = this.docLocks.get(id) ?? Promise.resolve();
    // 先前临界区失败不阻断后续（每个临界区各自感知成败）。
    const next = chain.then(fn, fn);
    this.docLocks.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  /**
   * 删除书库文档（Issue #11）：删除标记先行 + 成果移除。
   *
   * - **删除标记先行**：从内存 documents 移除条目并原子写回 documents.json。
   *   书库清单以 documents.json 为唯一持久真源——重开书库/重启不恢复已删除
   *   记录（验收 4）；所有按 getDocument 判定文档存在的既有端点此后自然 404。
   * - 标记与运行中任务的成果写入按文档串行（withDocLock）：标记落盘前在途
   *   写入先落盘（随后随成果移除清掉），标记落盘后的写入被写前存在性检查
   *   丢弃（解析/译文保存路径的拦截，验收 3）。
   * - 本方法移除书库 PDF 副本（library/<sha256>.pdf）与阅读位置
   *   （progress/<sha256>.json）；解析（parses/<docId>/）与译文
   *   （translations/<docId>/）由各存储的 deleteDoc 移除。逐项尽力删除，
   *   失败记入 warnings 返回（文档已不在书库清单，残留不可见、重启不恢复）。
   * - **导入源文件不受影响**：源文件本就不在书库内（导入时复制到书库），
   *   本方法不触碰任何导入源路径（删除语义为「删除书库副本」，验收 2）。
   */
  async deleteDocument(id) {
    if (!this.getDocument(id)) {
      const err = new Error('document not found');
      err.status = 404;
      throw err;
    }
    await this.withDocLock(id, async () => {
      const previous = this.documents[id];
      delete this.documents[id];
      try {
        await this.persistDocuments();
      } catch (err) {
        // 写回失败：磁盘仍是删除前状态，回滚内存条目保持一致（不产生半删除态）。
        this.documents[id] = previous;
        throw err;
      }
    });
    // 删除标记已落盘：此后该文档的成果写入均被写前检查丢弃，移除无并发写竞态。
    const warnings = [];
    for (const target of [this.pdfPath(id), path.join(this.progressDir, `${id}.json`)]) {
      try {
        await removePath(target);
      } catch (err) {
        warnings.push(`${path.relative(this.dataDir, target)}: ${err.message}`);
      }
    }
    this.docLocks.delete(id);
    return { warnings };
  }

  static identity(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  pdfPath(id) {
    return path.join(this.pdfDir, `${id}.pdf`);
  }

  hasPdf(id) {
    return fs.existsSync(this.pdfPath(id));
  }

  /** 读取内容寻址副本字节流（供页解析抽取单页使用）。 */
  readPdf(id) {
    if (!this.hasPdf(id)) {
      const err = new Error('document pdf missing');
      err.status = 404;
      throw err;
    }
    return fs.promises.readFile(this.pdfPath(id));
  }

  importPdf(buffer, name) {
    const task = this.importChain.then(() => this._importPdf(buffer, name));
    this.importChain = task.catch(() => {});
    return task;
  }

  async _importPdf(buffer, name) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new InvalidPdfError('empty upload');
    }
    if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new InvalidPdfError('not a PDF file');
    }
    let pageCount;
    try {
      const pdf = await PDFDocument.load(buffer, {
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

    const id = Library.identity(buffer);
    const existing = this.documents[id];
    if (existing) {
      return { document: existing, created: false };
    }

    if (!this.hasPdf(id)) {
      await writeFileAtomic(this.pdfPath(id), buffer);
    }
    const now = new Date().toISOString();
    const document = {
      id,
      sha256: id,
      name,
      pageCount,
      sizeBytes: buffer.length,
      createdAt: now,
      updatedAt: now,
      lastReadPage: null,
      lastReadAt: null,
    };
    this.documents[id] = document;
    await this.persistDocuments();
    return { document, created: true };
  }

  listDocuments() {
    return Object.values(this.documents).sort((a, b) => {
      const ta = a.lastReadAt ?? a.updatedAt;
      const tb = b.lastReadAt ?? b.updatedAt;
      return tb.localeCompare(ta);
    });
  }

  getDocument(id) {
    return this.documents[id] ?? null;
  }

  async getProgress(id) {
    const saved = readJson(path.join(this.progressDir, `${id}.json`), null);
    if (!saved) return { page: 1, zoom: 1, updatedAt: null };
    return clampProgress(saved, this.getDocument(id)?.pageCount);
  }

  async setProgress(id, page, zoom) {
    // 写入与删除标记按文档串行（Issue #11）：删除后到达的位置写入被存在性
    // 检查拒绝，不重建 progress/<id>.json。
    return this.withDocLock(id, () => this._setProgressNow(id, page, zoom));
  }

  async _setProgressNow(id, page, zoom) {
    const doc = this.getDocument(id);
    if (!doc) {
      const err = new Error('document not found');
      err.status = 404;
      throw err;
    }
    const progress = {
      ...clampProgress({ page, zoom }, doc.pageCount),
      updatedAt: new Date().toISOString(),
    };
    await writeFileAtomic(path.join(this.progressDir, `${id}.json`), JSON.stringify(progress, null, 2));
    doc.lastReadPage = progress.page;
    doc.lastReadAt = progress.updatedAt;
    await this.persistDocuments();
    return progress;
  }
}
