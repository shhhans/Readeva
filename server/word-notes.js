import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeFileAtomic, removePath } from './fs-utils.js';

export const WORD_NOTES_SCHEMA_VERSION = 1;
/** 原文/结果文本上限（字符）：与选文同量级，契约可直接复用于后续选文译文保存。 */
export const MAX_WORD_NOTE_TEXT_LENGTH = 20_000;
/** 查询结果来源种类（展示标注；不参与产物内容身份）。Issue #57 起含选文译文（translation）。 */
export const WORD_NOTE_KINDS = new Set(['dictionary', 'llm', 'translation']);
/** 来源范围条目上限：单词查询为 1，选文译文为跨单元组合范围（Issue #57 起复用）。 */
export const MAX_WORD_NOTE_RANGES = 64;
/** 文字单元/内容块 id 形态（与译文 blockId/regionId 同规则）。 */
export const WORD_NOTE_ID_PART_PATTERN = /^[\w.-]{1,64}$/;

/**
 * 来源范围校验（Issue #56，Issue #57 选文译文复用）：每条 { unitId, textStart, textEnd }，
 * unitId 形态与块/区域 id 同规则，起点/终点为非负整数且起点 ≤ 终点。范围是关联信息，
 * 不参与产物内容身份。合法返回归一化数组（无范围时为空数组），非法返回 null。
 */
export function validateWordNoteSourceRanges(ranges) {
  if (ranges === undefined || ranges === null) return [];
  if (!Array.isArray(ranges) || ranges.length > MAX_WORD_NOTE_RANGES) return null;
  const normalized = [];
  for (const range of ranges) {
    if (!range || typeof range !== 'object' || Array.isArray(range)) return null;
    const unitId = typeof range.unitId === 'string' ? range.unitId.trim() : '';
    if (!WORD_NOTE_ID_PART_PATTERN.test(unitId)) return null;
    const start = Number(range.textStart);
    const end = Number(range.textEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) return null;
    normalized.push({ unitId, textStart: start, textEnd: end });
  }
  return normalized;
}
/** 产物身份形态：64 位小写十六进制 SHA-256。 */
export const WORD_NOTE_ID_PATTERN = /^[0-9a-f]{64}$/;

/**
 * 产物内容身份（Issue #56）：SHA-256 仅由原文内容与结果内容产生——编码为
 * 两元素 JSON 数组的 ECMAScript JSON 序列化。该编码确定且无歧义：字符串按
 * JSON 转义规则单射（引号/反斜杠/控制字符均被转义），数组元素边界不会被
 * 内容中的任何字符破坏。不包含位置、插入锚点、时间戳与查询类型；解析有效性
 * （parseId 绑定）独立保留，与内容身份隔离。
 */
export function noteIdentity(sourceText, resultText) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([String(sourceText), String(resultText)]))
    .digest('hex');
}

/**
 * 保存产物存储（Issue #56，Issue #57 起复用于选文译文）：以「文档身份 + 页解析身份
 * （parseId）」为单位持久保存显式保存的阅读产物（单词释义与选文译文）。
 *
 * - 落盘路径 `word-notes/<docId>/<parseId>.json`：一个 parseId 一个文件，产物与
 *   解析身份天然绑定；页解析被替换（新 parseId）后旧产物不再出现在查询结果里，
 *   旧文件由重新解析的替换流程经 `clear` 真删（与译文 #9 替换语义一致）。
 * - 每条产物绑定：documentId、parseId、页码、原文内容（sourceText）、结果内容
 *   （resultText）、身份（noteIdentity 的 SHA-256）、来源种类与引擎（展示标注，
 *   不参与身份）、来源范围与插入锚点（关联信息，不参与身份）。
 * - 同一保存集合内相同身份只有一块：保存前按身份查找，命中返回原块（调用方
 *   以 duplicated 语义响应，客户端定位已有块、保持原插入位置）。
 * - 服务重启后直接从磁盘取回（客户端重开恢复），不重新查询。
 * - 写入是读-改-写：同一文件的并发保存按文件串行链执行，不丢条目；调用方必须
 *   在 `library.withDocLock` 临界区内复核文档存在与 parseId 一致后再写入
 *   （CODING_STANDARDS §4 异步写不变量）。
 */
export class WordNoteStore {
  constructor(dataDir) {
    this.root = path.join(path.resolve(dataDir), 'word-notes');
    fs.mkdirSync(this.root, { recursive: true });
    /** 每个产物文件的读-改-写串行链：file → Promise。 */
    this.saveChains = new Map();
  }

  docDir(docId) {
    return path.join(this.root, docId);
  }

  fileFor(docId, parseId) {
    return path.join(this.docDir(docId), `${parseId}.json`);
  }

  /** 读取绑定某次解析的全部产物（保存顺序）；无记录/身份不符返回空数组。 */
  list(docId, parseId) {
    const record = readJson(this.fileFor(docId, parseId), null);
    if (!record || record.parseId !== parseId) return [];
    return Object.values(record.notes ?? {});
  }

  /** 按身份查找既有产物（去重）；无则 null。 */
  find(docId, parseId, noteId) {
    const record = readJson(this.fileFor(docId, parseId), null);
    if (!record || record.parseId !== parseId) return null;
    return record.notes?.[noteId] ?? null;
  }

  /**
   * 保存一条产物（串行链内读-改-写）。调用方必须已完成 parseId 一致性校验与
   * 去重检查；文件内的 parseId 与目标不一致时拒绝写入（防御：不把产物写进
   * 其他解析的文件）。
   */
  save(docId, parseId, entry) {
    const file = this.fileFor(docId, parseId);
    const chain = this.saveChains.get(file) ?? Promise.resolve();
    const next = chain.then(() => this._saveNow(file, docId, parseId, entry));
    // 链上错误不阻断后续保存（每条保存各自感知成败）。
    this.saveChains.set(
      file,
      next.catch(() => {}),
    );
    return next;
  }

  async _saveNow(file, docId, parseId, entry) {
    fs.mkdirSync(this.docDir(docId), { recursive: true });
    const record = readJson(file, null) ?? {
      schemaVersion: WORD_NOTES_SCHEMA_VERSION,
      documentId: docId,
      parseId,
      notes: {},
    };
    if (record.parseId !== parseId) {
      throw new Error(`word note record parseId mismatch: expected ${parseId}, found ${record.parseId}`);
    }
    record.notes ??= {};
    record.notes[entry.id] = entry;
    await writeFileAtomic(file, JSON.stringify(record, null, 2));
    return entry;
  }

  /**
   * 删除一条产物（串行链内读-改-写，与保存同链保证一致性）。
   * 返回被删除的条目；产物不存在（或文件/身份不符）返回 null（调用方 404）。
   * 只移除单条条目；其他产物、原文与查询缓存不受影响；文件变空保留空 notes 对象。
   */
  remove(docId, parseId, noteId) {
    const file = this.fileFor(docId, parseId);
    const chain = this.saveChains.get(file) ?? Promise.resolve();
    const next = chain.then(() => this._removeNow(file, docId, parseId, noteId));
    this.saveChains.set(
      file,
      next.catch(() => {}),
    );
    return next;
  }

  async _removeNow(file, docId, parseId, noteId) {
    const record = readJson(file, null);
    if (!record || record.parseId !== parseId) return null;
    const notes = record.notes ?? {};
    const removed = notes[noteId];
    if (!removed) return null;
    delete notes[noteId];
    await writeFileAtomic(file, JSON.stringify(record, null, 2));
    return removed;
  }

  /**
   * 清除绑定某次解析的全部产物（Issue #9 重新解析替换语义 / 成果包覆盖导入）：
   * 删除 `word-notes/<docId>/<parseId>.json` 整个文件。与该文件上的在途保存/
   * 删除共用同一条串行链——替换完成时已入链的旧产物保存先执行、随后整体清除。
   * 文件不存在（已清除/从未保存）时静默完成。
   */
  clear(docId, parseId) {
    const file = this.fileFor(docId, parseId);
    const chain = this.saveChains.get(file) ?? Promise.resolve();
    const next = chain.then(() => this._clearNow(file));
    this.saveChains.set(
      file,
      next.catch(() => {}),
    );
    return next;
  }

  async _clearNow(file) {
    await fs.promises.rm(file, { force: true });
  }

  /**
   * 删除文档的全部产物（Issue #11 删除联动）：移除 word-notes/<docId>/ 目录，
   * 并清理该文档的串行写链条目。目录不存在（从未保存/已删除）时静默成功。
   * 时序：本方法在书库删除标记落盘之后调用（标记先行）——标记后的保存被写前
   * 存在性检查丢弃，目录移除后无写入可重建产物文件。
   */
  async deleteDoc(docId) {
    const warnings = [];
    const dir = this.docDir(docId);
    try {
      await removePath(dir);
    } catch (err) {
      warnings.push(`word-notes/${docId}: ${err.message}`);
    }
    for (const file of [...this.saveChains.keys()]) {
      if (path.dirname(file) === dir) this.saveChains.delete(file);
    }
    return warnings;
  }
}
