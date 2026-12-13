import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeFileAtomic } from './fs-utils.js';
import { normalizeLookupKey } from './dictionary.js';

/**
 * 个人词典第一阶段（Issue #85）：统一资产模型与 mock 词典存储。
 *
 * 领域对象（见 GLOSSARY.md）：
 * - **来源词典**：提供词条、义项、原释义及例句的依据来源；第一阶段为标识清楚的
 *   模拟来源（server/mock-dictionary.json，manifest 标注 mock: true）。
 * - **词条 / 义项**：来源词典对表达与其某一种含义的收录；义项是正式收录所援引
 *   的依据，义项 id 由词典数据提供且稳定。
 * - **学习资产**：个人积累中拥有独立稳定身份的表达及其特定含义；同一来源
 *   同一词条义项复用同一资产（不靠释义文本哈希或 LLM 自造解释做身份）。
 * - **阅读记录**：一次主动收录保留的原句快照、句中形式与阅读出处（文档、页码、
 *   parseId、锚点与来源范围），独立于文档生命周期持久。
 * - **待匹配候选**：尚未找到词典依据、由用户主动保留的表达及语境；绑定义项后
 *   转正为资产（保留原阅读语境），候选记录保留 bound 状态可追溯。
 * - **行为记录**：实际发生的交互事件及时间（发现/收录/保留候选/绑定/删除），
 *   已匹配行为关联资产、候选行为关联候选。
 */

export const VOCABULARY_SCHEMA_VERSION = 1;
/** 原句快照上限（字符）：与查词句子上下文同量级，防御性截断在调用方完成。 */
export const MAX_VOCAB_SENTENCE_LENGTH = 4000;
/** 候选/表达文本上限（字符）。 */
export const MAX_VOCAB_EXPRESSION_LENGTH = 120;
/** 句中形式上限（字符）。 */
export const MAX_VOCAB_FORM_LENGTH = 200;
/** 行为记录上限（条）：超出丢弃最旧事件，防止无界增长。 */
export const MAX_VOCAB_EVENTS = 2000;
/** 单个资产/候选的阅读记录上限（条）：防御性上限。 */
export const MAX_VOCAB_READINGS = 500;
/** 行为记录类型（只记录实际发生的交互）。 */
export const VOCABULARY_EVENT_TYPES = new Set([
  'discover',
  'recommendation-shown',
  'collected',
  'candidate-kept',
  'candidate-bound',
  'asset-deleted',
  'candidate-deleted',
]);

/** 来源义项去重键：来源 id + 词条 id + 义项 id。 */
export function assetIdentity(sourceId, entryId, senseId) {
  return crypto
    .createHash('sha256')
    .update(`${String(sourceId)}\u0000${String(entryId)}\u0000${String(senseId)}`)
    .digest('hex');
}

/** 候选身份：归一化表达文本（与资产身份体系分离；候选尚未有词典依据）。 */
export function candidateIdentity(expressionKey) {
  return crypto
    .createHash('sha256')
    .update(`candidate\u0000${String(expressionKey)}`)
    .digest('hex');
}

/**
 * 阅读记录身份：优先使用客户端操作标识；旧客户端使用语境编码（原句快照、句中形式、文档、解析身份、
 * 页码、锚点与来源范围）。同一操作的网络重试产生完全相同的载荷 → 同一身份 →
 * 不重复追加；不同语境（不同原句/文档/位置）产生不同身份 → 正常追加。
 * 身份不包含资产/候选 id：候选转正绑定时阅读记录可按同一身份去重迁移。
 */
export function readingIdentity({
  operationId,
  sentence,
  form,
  documentId,
  parseId,
  page,
  anchorUnitId,
  sourceRanges,
}) {
  return crypto
    .createHash('sha256')
    .update(
      operationId
        ? JSON.stringify(['operation', operationId])
        : JSON.stringify([
            String(sentence ?? ''),
            String(form ?? ''),
            String(documentId ?? ''),
            String(parseId ?? ''),
            Number(page ?? 0),
            String(anchorUnitId ?? ''),
            Array.isArray(sourceRanges) ? sourceRanges : [],
          ]),
    )
    .digest('hex');
}

/**
 * 来源词典（第一阶段：单一 mock 词典）。数据自编合成、明确标注模拟属性；
 * 词条/义项/来源引用均可稳定标识，模型按 Collins/Cambridge/Merriam-Webster/Oxford
 * 公开格式设计（义项层级、来源原文、释义语言、例句与用法标签按数据实际情况提供）。
 * 构造时同步加载并做结构校验——mock 词典缺失或损坏属于部署错误，启动即失败。
 */
export class MockDictionary {
  constructor(filePath) {
    this.filePath = path.resolve(filePath);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (err) {
      throw new Error(`mock dictionary is missing or unreadable: ${this.filePath} (${err.message})`);
    }
    if (
      raw?.kind !== 'readeva-mock-dictionary' ||
      !Array.isArray(raw.sources) ||
      !Array.isArray(raw.entries)
    ) {
      throw new Error(`mock dictionary structure is invalid: ${this.filePath}`);
    }
    if (raw.sources.length !== 1) {
      // 第一阶段单一来源；多来源对齐留后续阶段。
      throw new Error('mock dictionary must declare exactly one source in stage 1');
    }
    const source = raw.sources[0];
    if (!source?.id || source.mock !== true) {
      throw new Error('mock dictionary source must declare an id and mock: true');
    }
    this.manifest = raw;
    this.sourceMeta = {
      id: source.id,
      displayName: source.displayName ?? source.id,
      mock: true,
      snapshot: source.snapshot ?? null,
      notice: source.notice ?? raw.notice ?? null,
      language: source.language ?? null,
      entryCount: raw.entries.length,
      senseCount: raw.entries.reduce((count, entry) => count + (entry.senses?.length ?? 0), 0),
    };
    /** 查询索引：归一化键（词条 + 声明的变形/搭配形式）→ { entry, form }。 */
    this.index = new Map();
    for (const entry of raw.entries) {
      if (!entry?.entryId || !Array.isArray(entry.senses)) {
        throw new Error(`mock dictionary entry is invalid: ${entry?.entryId ?? '(missing id)'}`);
      }
      for (const sense of entry.senses) {
        if (!sense?.senseId) {
          throw new Error(`mock dictionary sense is invalid in entry ${entry.entryId}`);
        }
      }
      const keys = [entry.headword, ...(Array.isArray(entry.forms) ? entry.forms : [])];
      for (const form of keys) {
        const key = normalizeLookupKey(form);
        if (key && !this.index.has(key)) this.index.set(key, { entry, form });
      }
    }
  }

  get source() {
    return this.sourceMeta;
  }

  /** 表达查询（归一化：小写/空白折叠/弯引号折算，复用词典查询归一化规则）。 */
  lookup(expression) {
    const key = normalizeLookupKey(expression);
    if (!key) return null;
    return this.index.get(key) ?? null;
  }

  /**
   * 义项引用解析（程序严格校验：引用必须真实存在于来源词典）。
   * 来源 id、词条 id、义项 id 任一不符返回 null（调用方拒绝）。
   */
  resolveSense(sourceId, entryId, senseId) {
    if (sourceId !== this.sourceMeta.id) return null;
    const entry = this.manifest.entries.find((item) => item.entryId === entryId);
    if (!entry) return null;
    const sense = entry.senses.find((item) => item.senseId === senseId);
    if (!sense) return null;
    return { entry, sense };
  }
}

/**
 * 个人词典存储：assets/candidates/events 三类对象统一落盘到
 * `vocabulary/vocabulary.json`（单用户本地书库，单文件规模可控）。
 *
 * - 资产身份独立于文档与 parseId；阅读记录快照独立于解析替换与文档删除保留。
 * - 写入经「内存全量状态 + 串行写链 + 原子写」：并发操作按链合并落盘，不丢条目
 *   （与 library.persistDocuments 同模式）；调用方负责在 library.withDocLock
 *   临界区内复核文档存在与 parseId 一致后再触发写入（CODING_STANDARDS §4）。
 * - 服务重启后直接取回，不重建（重启持久化验收）。
 */
export class VocabularyStore {
  constructor(dataDir) {
    this.dir = path.join(path.resolve(dataDir), 'vocabulary');
    fs.mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, 'vocabulary.json');
    const saved = readJson(this.file, null);
    this.data =
      saved && saved.schemaVersion === VOCABULARY_SCHEMA_VERSION && saved.assets && saved.candidates
        ? saved
        : { schemaVersion: VOCABULARY_SCHEMA_VERSION, assets: {}, candidates: {}, events: [] };
    this.data.assets ??= {};
    this.data.candidates ??= {};
    this.data.events ??= [];
    this.writeChain = Promise.resolve();
  }

  /** 串行写链内的变更 + 原子落盘：fn 为同步变更函数。 */
  mutate(fn) {
    const next = this.writeChain.then(() => {
      fn();
      return writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
    });
    this.writeChain = next.catch(() => {});
    return next;
  }

  /* ---------------- 行为记录 ---------------- */

  /** 记录实际发生的行为事件（时间 + 类型 + 关联对象）；超出上限丢弃最旧。 */
  recordEvent({ type, assetId = null, candidateId = null, detail = null, id = crypto.randomUUID() }) {
    if (!VOCABULARY_EVENT_TYPES.has(type)) {
      throw new Error(`unknown vocabulary event type: ${type}`);
    }
    return this.mutate(() => {
      this.data.events.push({
        id,
        type,
        at: new Date().toISOString(),
        assetId,
        candidateId,
        detail,
      });
      if (this.data.events.length > MAX_VOCAB_EVENTS) {
        this.data.events = this.data.events.slice(-MAX_VOCAB_EVENTS);
      }
    });
  }

  linkRecommendation(id, { assetId = null, candidateId = null }) {
    const event = this.data.events.find((item) => item.id === id && item.type === 'recommendation-shown');
    if (event) {
      event.assetId = assetId;
      event.candidateId = candidateId;
    }
  }
  eventsFor({ assetId = null, candidateId = null } = {}) {
    return this.data.events.filter(
      (event) =>
        (assetId ? event.assetId === assetId : true) &&
        (candidateId ? event.candidateId === candidateId : true),
    );
  }

  /** 最近的行为记录（最新优先；供查看与后续阶段评估）。 */
  recentEvents(limit = 50) {
    return this.data.events.slice(-limit).reverse();
  }

  /* ---------------- 学习资产 ---------------- */

  findAsset(identity) {
    return this.data.assets[identity] ?? null;
  }

  /**
   * 新建学习资产（义项快照冻结自词典数据；调用方已完成身份去重检查）。
   */
  createAsset({ identity, source, entry, sense }) {
    const now = new Date().toISOString();
    const asset = {
      id: crypto.randomUUID(),
      sourceReferences: [
        { sourceId: source.id, entryId: entry.entryId, senseId: sense.senseId, snapshot: source.snapshot },
      ],
      kind: 'asset',
      sourceId: source.id,
      sourceName: source.displayName,
      sourceSnapshot: source.snapshot,
      entryId: entry.entryId,
      senseId: sense.senseId,
      headword: entry.headword,
      expressionType: entry.type ?? null,
      // 义项快照：正式收录所援引的依据在收录时刻的冻结副本（模型容纳义项层级、
      // 来源原文、释义语言、例句与用法标签，按数据实际情况提供）。
      sense: {
        senseId: sense.senseId,
        definition: sense.definition ?? null,
        definitionLanguage: sense.definitionLanguage ?? null,
        labels: Array.isArray(sense.labels) ? sense.labels : [],
        examples: Array.isArray(sense.examples) ? sense.examples : [],
        translations: Array.isArray(sense.translations) ? sense.translations : [],
      },
      readings: [],
      createdAt: now,
      updatedAt: now,
    };
    this.data.assets[identity] = asset;
    return asset;
  }

  /**
   * 追加阅读记录（按 readingIdentity 去重：同一操作重试幂等）。
   * 返回 { duplicated }；owner 为资产或候选（readings 数组宿主）。
   */
  appendReading(owner, reading) {
    const id = readingIdentity(reading);
    if (owner.readings.some((item) => item.id === id)) return { id, duplicated: true };
    if (owner.readings.length >= MAX_VOCAB_READINGS) {
      throw new Error('reading records exceed the per-owner limit');
    }
    owner.readings.push({ id, ...reading });
    owner.updatedAt = new Date().toISOString();
    return { id, duplicated: false };
  }

  latestCapturedAt(owner) {
    let latest = owner.createdAt ?? null;
    for (const reading of owner.readings) {
      if (reading.capturedAt && (!latest || reading.capturedAt > latest)) latest = reading.capturedAt;
    }
    return latest;
  }

  /** 资产列表摘要（按最近收录排序；q 搜索词条/释义/翻译/原句）。 */
  listAssets({ q = '' } = {}) {
    const needle = String(q ?? '')
      .trim()
      .toLowerCase();
    const assets = Object.values(this.data.assets)
      .filter((asset) => {
        if (!needle) return true;
        const haystacks = [
          asset.headword ?? '',
          asset.sense?.definition ?? '',
          ...(asset.sense?.translations ?? []).map((t) => t?.text ?? ''),
          ...asset.readings.map((r) => r.sentence ?? ''),
        ];
        return haystacks.some((text) => String(text).toLowerCase().includes(needle));
      })
      .map((asset) => ({
        id: asset.id,
        headword: asset.headword,
        entryId: asset.entryId,
        senseId: asset.senseId,
        expressionType: asset.expressionType,
        sourceId: asset.sourceId,
        sourceName: asset.sourceName,
        sourceSnapshot: asset.sourceSnapshot,
        senseSummary: {
          definition: asset.sense?.definition ?? null,
          translation:
            asset.sense?.translations?.find((t) => typeof t?.text === 'string' && t.text)?.text ?? null,
          labels: asset.sense?.labels ?? [],
        },
        readingsCount: asset.readings.length,
        lastCapturedAt: this.latestCapturedAt(asset),
        createdAt: asset.createdAt,
      }))
      .sort((a, b) => {
        const ta = a.lastCapturedAt ?? a.createdAt ?? '';
        const tb = b.lastCapturedAt ?? b.createdAt ?? '';
        if (ta !== tb) return tb.localeCompare(ta);
        return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
      });
    return assets;
  }

  getAsset(id) {
    return Object.values(this.data.assets).find((asset) => asset.id === id) ?? null;
  }

  deleteAsset(id) {
    const key = Object.keys(this.data.assets).find((item) => this.data.assets[item].id === id);
    if (!key) return false;
    delete this.data.assets[key];
    return true;
  }

  /* ---------------- 待匹配候选 ---------------- */

  findCandidateByKey(expressionKey, reading) {
    const candidates = Object.values(this.data.candidates).filter(
      (candidate) => candidate.expressionKey === expressionKey,
    );
    const readingId = readingIdentity(reading);
    return (
      candidates.find((candidate) => candidate.readings.some((item) => item.id === readingId)) ??
      candidates.find((candidate) => candidate.status === 'pending') ??
      null
    );
  }

  getCandidate(id) {
    return this.data.candidates[id] ?? null;
  }

  /** 新建候选（调用方已完成表达键去重检查）。 */
  createCandidate({ expression, expressionKey }) {
    const now = new Date().toISOString();
    const candidate = {
      id: this.data.candidates[candidateIdentity(expressionKey)]
        ? crypto.randomUUID()
        : candidateIdentity(expressionKey),
      kind: 'candidate',
      expression,
      expressionKey,
      status: 'pending',
      boundAssetId: null,
      readings: [],
      createdAt: now,
      updatedAt: now,
    };
    this.data.candidates[candidate.id] = candidate;
    return candidate;
  }

  /** 候选列表（按最近收录排序；status 筛选 pending/bound/all）。 */
  listCandidates({ status = 'all' } = {}) {
    return Object.values(this.data.candidates)
      .filter((candidate) => (status === 'all' ? true : candidate.status === status))
      .map((candidate) => ({
        id: candidate.id,
        expression: candidate.expression,
        status: candidate.status,
        boundAssetId: candidate.boundAssetId,
        readingsCount: candidate.readings.length,
        latestReading: candidate.readings.length
          ? {
              sentence: candidate.readings[candidate.readings.length - 1].sentence,
              documentName: candidate.readings[candidate.readings.length - 1].documentName,
              page: candidate.readings[candidate.readings.length - 1].page,
              capturedAt: candidate.readings[candidate.readings.length - 1].capturedAt,
            }
          : null,
        lastCapturedAt: this.latestCapturedAt(candidate),
        createdAt: candidate.createdAt,
      }))
      .sort((a, b) => {
        const ta = a.lastCapturedAt ?? a.createdAt ?? '';
        const tb = b.lastCapturedAt ?? b.createdAt ?? '';
        if (ta !== tb) return tb.localeCompare(ta);
        return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
      });
  }

  /** 候选绑定转正：状态置 bound 并保留资产引用（原阅读语境迁移到资产）。 */
  bindCandidate(candidate, assetId) {
    candidate.status = 'bound';
    candidate.boundAssetId = assetId;
    candidate.updatedAt = new Date().toISOString();
  }

  deleteCandidate(id) {
    if (!this.data.candidates[id]) return false;
    delete this.data.candidates[id];
    return true;
  }
}

/**
 * 阅读记录定位有效性（服务端真源）：文档仍在书库、页解析仍成功且 parseId 一致、
 * 锚点仍存在于当前解析（块 id 或行级单元 id）→ 有效可返回原文；否则给出明确失效
 * 原因（不误跳到新解析中的其他文字；重新绑定留待可靠确认后进行）。
 */
export function readingLocation(reading, { library, parseStore }) {
  const documentId = String(reading?.documentId ?? '');
  if (!documentId) return { valid: false, reason: 'document-missing' };
  const doc = library.getDocument(documentId);
  if (!doc) return { valid: false, reason: 'document-missing' };
  const page = Number(reading?.page);
  if (!Number.isInteger(page) || page < 1 || page > doc.pageCount) {
    return { valid: false, reason: 'parse-missing' };
  }
  const record = parseStore.getRecord(documentId, page);
  if (!record || record.status !== 'succeeded') {
    return { valid: false, reason: 'parse-missing' };
  }
  if (record.parseId !== reading.parseId) {
    return { valid: false, reason: 'parse-replaced' };
  }
  const anchor = String(reading?.anchorUnitId ?? '');
  if (!anchor) return { valid: false, reason: 'anchor-missing' };
  const inBlocks = (Array.isArray(record.blocks) ? record.blocks : []).some((b) => b?.id === anchor);
  const inUnits = (Array.isArray(record.layout?.textUnits) ? record.layout.textUnits : []).some(
    (unit) => unit?.id === anchor,
  );
  if (!inBlocks && !inUnits) return { valid: false, reason: 'anchor-missing' };
  return { valid: true, reason: null };
}
