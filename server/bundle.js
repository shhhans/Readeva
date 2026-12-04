/**
 * 成果包导出/导入（Issue #10）。
 *
 * 成果包 = 关联一致的成果快照：当前已完成页的页解析（含内容块与相关资源）、
 * 按「页记录 parseId」绑定的译文、阅读位置、PDF 内容身份（sha256）与格式版本；
 * 不包含 PDF 本体。文档名只是元数据，不作为身份依据（沿用内容身份）。
 *
 * 快照一致性（导出）：同一语义下取得——先读页记录确定 parseId，再按该 parseId
 * 读绑定译文文件（**不扫 translations/ 目录**：避免重新解析替换链路上讨论过的
 * 残留文件被带进成果包），最后复核页记录 parseId 未被并发解析替换；被替换则
 * 重取（有限次），仍不一致时以最后一次「页记录 + 按其 parseId 读取的译文」为
 * 准并标注 stale。
 *
 * 导入（校验先行，任何写入前完成全部校验）：结构校验（含格式版本，未知/更高
 * 版本拒绝）→ 内容身份校验（目标文档必须存在且 sha256 与包内一致，否则报错且
 * 零写入）→ 冲突盘点（已有 vs 缺失页）→ 用户三选择：覆盖已有页面 / 仅导入缺失
 * 页面 / 取消（零写入）。写入复用既有原子写与译文串行链；parseId 以包内携带值
 * 为准（不按 blocks 重算——序列化差异会造成身份漂移，导致译文绑定错位）。
 */

import { noteIdentity, validateWordNoteSourceRanges, WORD_NOTE_ID_PART_PATTERN } from './word-notes.js';

export const BUNDLE_KIND = 'readeva.bundle';
export const BUNDLE_FORMAT_VERSION = 1;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** 快照复核重取上限：页解析被并发替换时最多重取次数（超出后标注 stale）。 */
const SNAPSHOT_RETRIES = 3;

export class BundleError extends Error {
  constructor(message, { status = 400, code = null } = {}) {
    super(message);
    this.name = 'BundleError';
    this.status = status;
    this.code = code;
  }
}

/* ---------------- 导出：关联一致快照 ---------------- */

/**
 * 构建成果包（导出）。阅读位置在导出开始时一次性读取；页快照逐页取得
 * （见 snapshotPage 的一致性三步）。保存产物（Issue #56）随页快照一并导出：
 * 与译文一样按「页记录 parseId」读取绑定文件，不扫 word-notes/ 目录。
 */
export async function buildBundle({ library, parseStore, translationStore, wordNoteStore, docId }) {
  const doc = library.getDocument(docId);
  if (!doc) {
    throw new BundleError('document not found', { status: 404 });
  }
  const progress = await library.getProgress(docId);
  const pages = [];
  for (let page = 1; page <= doc.pageCount; page += 1) {
    const snapshot = await snapshotPage({ parseStore, translationStore, wordNoteStore, docId, page });
    if (snapshot) pages.push(snapshot);
  }
  return {
    kind: BUNDLE_KIND,
    formatVersion: BUNDLE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    document: { sha256: doc.id, name: doc.name, pageCount: doc.pageCount },
    readingPosition: { page: progress.page, zoom: progress.zoom },
    pages,
  };
}

/**
 * 单页成果快照（仅已成功页；未开始/失败/进行中无成果可导出）：
 * ① 读页记录确定 parseId → ② 按该 parseId 读绑定译文 → ③ 复核页记录 parseId
 * 未被替换；被替换则重取（SNAPSHOT_RETRIES 次），仍不稳定则以最后一次读取为准
 * 并标注 stale（页记录与译文彼此关联一致，快照取自替换过渡期）。
 */
async function snapshotPage({ parseStore, translationStore, wordNoteStore, docId, page }) {
  let last = null;
  for (let attempt = 0; ; attempt += 1) {
    const record = parseStore.getRecord(docId, page);
    if (!record || record.status !== 'succeeded') return null;
    // 按页记录的 parseId 读绑定译文与保存产物（一个 parseId 一个文件），不扫目录。
    const translations = translationStore.list(docId, record.parseId);
    const wordNotes = wordNoteStore ? wordNoteStore.list(docId, record.parseId) : [];
    last = { page, parseId: record.parseId, parse: record, translations, wordNotes };
    if (attempt >= SNAPSHOT_RETRIES) break;
    const after = parseStore.getStatus(docId, page);
    if (after?.status === 'succeeded' && after.parseId === record.parseId) {
      return last;
    }
  }
  return { ...last, stale: true };
}

/* ---------------- 校验：结构（纯函数，零写入） ---------------- */

/** 结构校验。返回归一化后的包内容；非法抛 BundleError（400）。 */
export function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new BundleError('成果包必须是 JSON 对象');
  }
  if (bundle.kind !== BUNDLE_KIND) {
    throw new BundleError('不是 Readeva 成果包（kind 不符）');
  }
  const version = bundle.formatVersion;
  if (!Number.isInteger(version)) {
    throw new BundleError('成果包缺少格式版本（formatVersion）');
  }
  if (version !== BUNDLE_FORMAT_VERSION) {
    throw new BundleError(`成果包格式版本不受支持（${version}，当前支持 ${BUNDLE_FORMAT_VERSION}）`, {
      code: 'unsupported-version',
    });
  }
  if (bundle.exportedAt !== undefined && typeof bundle.exportedAt !== 'string') {
    throw new BundleError('成果包 exportedAt 非法');
  }

  const doc = bundle.document;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new BundleError('成果包缺少 document 元数据');
  }
  if (typeof doc.sha256 !== 'string' || !SHA256_PATTERN.test(doc.sha256)) {
    throw new BundleError('成果包 document.sha256 不是合法的 PDF 内容身份（sha256）');
  }
  if (!Number.isInteger(doc.pageCount) || doc.pageCount < 1) {
    throw new BundleError('成果包 document.pageCount 非法');
  }
  if (doc.name !== undefined && doc.name !== null && typeof doc.name !== 'string') {
    throw new BundleError('成果包 document.name 非法');
  }

  let readingPosition = null;
  if (bundle.readingPosition !== undefined && bundle.readingPosition !== null) {
    const position = bundle.readingPosition;
    if (!position || typeof position !== 'object' || Array.isArray(position)) {
      throw new BundleError('成果包 readingPosition 非法');
    }
    if (!Number.isInteger(position.page) || position.page < 1) {
      throw new BundleError('成果包 readingPosition.page 非法');
    }
    if (!Number.isFinite(position.zoom)) {
      throw new BundleError('成果包 readingPosition.zoom 非法');
    }
    readingPosition = { page: position.page, zoom: position.zoom };
  }

  if (!Array.isArray(bundle.pages)) {
    throw new BundleError('成果包缺少 pages 数组');
  }
  const seenPages = new Set();
  const pages = bundle.pages.map((entry, index) => {
    const ctx = `pages[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BundleError(`${ctx} 必须是对象`);
    }
    if (!Number.isInteger(entry.page) || entry.page < 1) {
      throw new BundleError(`${ctx}.page 非法`);
    }
    if (seenPages.has(entry.page)) {
      throw new BundleError(`${ctx}.page 重复（${entry.page}）`);
    }
    seenPages.add(entry.page);
    if (typeof entry.parseId !== 'string' || !SHA256_PATTERN.test(entry.parseId)) {
      throw new BundleError(`${ctx}.parseId 非法`);
    }
    const parse = entry.parse;
    if (!parse || typeof parse !== 'object' || Array.isArray(parse)) {
      throw new BundleError(`${ctx}.parse 缺失`);
    }
    if (parse.status !== 'succeeded') {
      throw new BundleError(`${ctx}.parse.status 必须为 succeeded`);
    }
    if (parse.parseId !== entry.parseId) {
      throw new BundleError(`${ctx}.parse.parseId 与页解析身份不一致`);
    }
    if (!Array.isArray(parse.blocks)) {
      throw new BundleError(`${ctx}.parse.blocks 必须是数组`);
    }
    if (!Array.isArray(entry.translations)) {
      throw new BundleError(`${ctx}.translations 必须是数组`);
    }
    const seenTranslations = new Set();
    const translations = entry.translations.map((item, itemIndex) => {
      const itemCtx = `${ctx}.translations[${itemIndex}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new BundleError(`${itemCtx} 必须是对象`);
      }
      if (item.parseId !== undefined && item.parseId !== entry.parseId) {
        throw new BundleError(`${itemCtx}.parseId 与页解析身份不一致`);
      }
      for (const field of ['id', 'sourceKey', 'targetLanguage', 'sourceKind']) {
        if (typeof item[field] !== 'string' || !item[field]) {
          throw new BundleError(`${itemCtx}.${field} 非法`);
        }
      }
      if (typeof item.text !== 'string') {
        throw new BundleError(`${itemCtx}.text 非法`);
      }
      if (item.sourceKind !== 'block' && item.sourceKind !== 'region' && item.sourceKind !== 'selection') {
        throw new BundleError(`${itemCtx}.sourceKind 非法`);
      }
      if (item.sourceKind === 'region') {
        // 区域译文（Issue #36）：必须携带合法 regionId 且 sourceKey 与区域一致
        //（与翻译接口的 regionId 校验同规则）。
        if (typeof item.regionId !== 'string' || !/^[\w.-]{1,64}$/.test(item.regionId)) {
          throw new BundleError(`${itemCtx}.regionId 非法`);
        }
        if (item.sourceKey !== `region:${item.regionId}`) {
          throw new BundleError(`${itemCtx}.sourceKey 与区域来源不一致`);
        }
      }
      if (item.id !== `${item.sourceKey}|${item.targetLanguage}`) {
        throw new BundleError(`${itemCtx}.id 与来源/目标语言不一致`);
      }
      if (seenTranslations.has(item.id)) {
        throw new BundleError(`${itemCtx} 重复（同一来源同语言多条）`);
      }
      seenTranslations.add(item.id);
      return item;
    });
    // 保存产物（Issue #56）：可选字段——#56 之前导出的成果包无此字段，视为空集合
    //（旧格式兼容，既有译文与旧成果可用性不受影响）。存在时逐条校验身份与关联信息，
    // 不接纳错配 parseId。
    let wordNotes = [];
    if (entry.wordNotes !== undefined && entry.wordNotes !== null) {
      if (!Array.isArray(entry.wordNotes)) {
        throw new BundleError(`${ctx}.wordNotes 必须是数组`);
      }
      const seenNotes = new Set();
      wordNotes = entry.wordNotes.map((item, itemIndex) => {
        const itemCtx = `${ctx}.wordNotes[${itemIndex}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new BundleError(`${itemCtx} 必须是对象`);
        }
        if (typeof item.id !== 'string' || !SHA256_PATTERN.test(item.id)) {
          throw new BundleError(`${itemCtx}.id 非法（必须是 64 位十六进制 SHA-256）`);
        }
        // 产物内容身份：导入前按原文与结果重算——id 必须等于
        // noteIdentity(sourceText, resultText)，不一致 400 且不发生任何写入；
        // 导入后同内容保存命中既有产物去重。
        if (item.id !== noteIdentity(item.sourceText, item.resultText)) {
          throw new BundleError(`${itemCtx}.id 与原文/结果内容身份不一致`);
        }
        if (item.parseId !== undefined && item.parseId !== entry.parseId) {
          throw new BundleError(`${itemCtx}.parseId 与页解析身份不一致`);
        }
        for (const field of ['sourceText', 'resultText']) {
          if (typeof item[field] !== 'string' || !item[field].trim()) {
            throw new BundleError(`${itemCtx}.${field} 非法`);
          }
        }
        if (item.kind !== 'dictionary' && item.kind !== 'llm' && item.kind !== 'translation') {
          throw new BundleError(`${itemCtx}.kind 非法`);
        }
        if (
          item.targetLanguage !== undefined &&
          item.targetLanguage !== null &&
          (typeof item.targetLanguage !== 'string' || item.targetLanguage.trim().length > 32)
        ) {
          throw new BundleError(`${itemCtx}.targetLanguage 非法`);
        }
        if (
          item.model !== undefined &&
          item.model !== null &&
          (typeof item.model !== 'string' || item.model.length > 128)
        ) {
          throw new BundleError(`${itemCtx}.model 非法`);
        }
        if (typeof item.anchorUnitId !== 'string' || !WORD_NOTE_ID_PART_PATTERN.test(item.anchorUnitId)) {
          throw new BundleError(`${itemCtx}.anchorUnitId 非法`);
        }
        if (validateWordNoteSourceRanges(item.sourceRanges) === null) {
          throw new BundleError(`${itemCtx}.sourceRanges 非法`);
        }
        if (seenNotes.has(item.id)) {
          throw new BundleError(`${itemCtx} 重复（同一产物身份多条）`);
        }
        seenNotes.add(item.id);
        return item;
      });
    }
    return {
      page: entry.page,
      parseId: entry.parseId,
      parse,
      translations,
      wordNotes,
      stale: entry.stale === true,
    };
  });

  return {
    formatVersion: version,
    exportedAt: typeof bundle.exportedAt === 'string' ? bundle.exportedAt : null,
    document: {
      sha256: doc.sha256,
      name: typeof doc.name === 'string' ? doc.name : null,
      pageCount: doc.pageCount,
    },
    readingPosition,
    pages,
  };
}

/* ---------------- 导入：校验与冲突盘点（零写入） ---------------- */

/**
 * 导入前校验与冲突盘点：
 * - 结构校验（含格式版本）；
 * - 内容身份校验：目标文档必须存在且 sha256 与包内一致（文档名不作为身份依据），
 *   不符报 409 且零写入；
 * - 逐页比对本地解析成果：已有（冲突）页 vs 缺失页；包内页码超出文档页数视为
 *   结构与目标不匹配（400）。
 */
export function inspectBundle({ bundle, doc, parseStore }) {
  const validated = validateBundle(bundle);
  if (doc.id !== validated.document.sha256) {
    throw new BundleError('成果包与当前文档内容身份不匹配（PDF 内容不同），未写入任何成果', {
      status: 409,
      code: 'identity-mismatch',
    });
  }
  const conflictPages = [];
  const missingPages = [];
  for (const page of validated.pages) {
    if (page.page > doc.pageCount) {
      throw new BundleError(`成果包页码超出当前文档页数（page ${page.page} > ${doc.pageCount}）`);
    }
    const local = parseStore.getStatus(doc.id, page.page);
    if (local?.status === 'succeeded') conflictPages.push(page.page);
    else missingPages.push(page.page);
  }
  return { validated, conflictPages, missingPages };
}

/* ---------------- 导入：应用三选择之一 ---------------- */

/**
 * 应用导入（inspectBundle 的全部校验在写入前再次执行——错误匹配零写入）：
 * - overwrite（覆盖已有页面）：以包内「页解析 + 绑定译文」整体替换——解析记录
 *   以包内 parseId 原样落盘，该 parseId 的译文文件先清空再写入包内译文；被替换
 *   的本地旧 parseId 绑定译文随替换清除（与重新解析 #9 替换语义一致：先写新
 *   记录后清旧译文，清除失败仅记日志不阻断导入）；
 * - missing（仅导入缺失页面）：只写本地尚无解析成果的页，不触碰已有页的解析与
 *   译文；
 * - 阅读位置恢复口径：任一页写入成功即恢复包内阅读位置（快照恢复语义，覆盖本地
 *   当前值）；取消或零写入（无缺失页可补）时不改动任何本地状态。
 *
 * 页写入顺序：解析记录（原子写）→ 译文（同一 parseId 文件的既有串行链）——与
 * 运行时的解析/翻译保存并发安全（链内串行，不丢条目）。
 */
export async function applyBundleImport({
  bundle,
  doc,
  parseStore,
  translationStore,
  wordNoteStore,
  library,
  mode,
}) {
  if (mode !== 'overwrite' && mode !== 'missing') {
    throw new BundleError('导入模式非法（overwrite = 覆盖已有页面，missing = 仅导入缺失页面）');
  }
  const { validated, conflictPages, missingPages } = inspectBundle({ bundle, doc, parseStore });
  const targetPages =
    mode === 'overwrite'
      ? validated.pages
      : validated.pages.filter((page) => missingPages.includes(page.page));

  let translationsWritten = 0;
  let wordNotesWritten = 0;
  for (const page of targetPages) {
    // 删除联动（Issue #11）：每页写入与文档删除的标记步骤按文档串行
    //（library.withDocLock）；文档在导入中途被删除时中止（404），已写入页
    // 随后随删除清理，后续页不再写入——不重建被删除文档的任何成果。
    let aborted = false;
    await library.withDocLock(doc.id, async () => {
      if (!library.getDocument(doc.id)) {
        aborted = true;
        return;
      }
      const previous = parseStore.getRecord(doc.id, page.page);
      const previousParseId = previous?.status === 'succeeded' ? previous.parseId : null;
      // ① 页解析整体写入（parseId 以包内携带值为准，不重算）。
      await parseStore.importResult(doc.id, page.page, {
        parseId: page.parseId,
        blocks: page.parse.blocks,
        layout: page.parse.layout ?? null,
        meta: page.parse.meta ?? null,
        updatedAt: typeof page.parse.updatedAt === 'string' ? page.parse.updatedAt : undefined,
      });
      // ② 绑定译文随页解析整体导入：覆盖语义先清空该 parseId 译文再写入包内译文。
      if (mode === 'overwrite') {
        await translationStore.clear(doc.id, page.parseId);
        // 保存产物（Issue #56）同样随覆盖导入整体替换：先清空该 parseId 产物再写入。
        if (wordNoteStore) await wordNoteStore.clear(doc.id, page.parseId);
      }
      for (const entry of page.translations) {
        await translationStore.save(doc.id, page.parseId, {
          ...entry,
          documentId: doc.id,
          parseId: page.parseId,
          page: page.page,
        });
        translationsWritten += 1;
      }
      // 保存产物写入（Issue #56）：与译文同在文档锁临界区内，以包内携带值为准。
      for (const entry of page.wordNotes ?? []) {
        await wordNoteStore.save(doc.id, page.parseId, {
          ...entry,
          documentId: doc.id,
          parseId: page.parseId,
          page: page.page,
        });
        wordNotesWritten += 1;
      }
      // ③ 被替换的旧解析身份绑定译文与产物清除（先写新记录后清旧；失败仅记日志）。
      if (previousParseId && previousParseId !== page.parseId) {
        try {
          await translationStore.clear(doc.id, previousParseId);
        } catch (err) {
          console.warn(
            `clear replaced translations failed (doc=${doc.id} page=${page.page} parseId=${previousParseId}): ${err.message}`,
          );
        }
        if (wordNoteStore) {
          try {
            await wordNoteStore.clear(doc.id, previousParseId);
          } catch (err) {
            console.warn(
              `clear replaced word notes failed (doc=${doc.id} page=${page.page} parseId=${previousParseId}): ${err.message}`,
            );
          }
        }
      }
    });
    if (aborted) {
      throw new BundleError('文档在导入期间被删除，剩余页面未写入', { status: 404 });
    }
  }

  let readingPosition = null;
  if (targetPages.length > 0 && validated.readingPosition) {
    const progress = await library.setProgress(
      doc.id,
      validated.readingPosition.page,
      validated.readingPosition.zoom,
    );
    readingPosition = { page: progress.page, zoom: progress.zoom };
  }

  return {
    mode,
    writtenPages: targetPages.map((page) => page.page),
    replacedPages: targetPages.map((page) => page.page).filter((p) => conflictPages.includes(p)),
    addedPages: targetPages.map((page) => page.page).filter((p) => !conflictPages.includes(p)),
    skippedPages: mode === 'missing' ? [...conflictPages] : [],
    translationsWritten,
    wordNotesWritten,
    readingPosition,
  };
}
