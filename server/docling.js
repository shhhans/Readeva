import crypto from 'node:crypto';
import { PDFDocument } from 'pdf-lib';

/**
 * Docling 服务适配层。
 *
 * 通过可配置的 HTTP 地址访问独立 Docling 服务（docling-serve 兼容接口）：
 *   1. POST /v1/convert/file/async   —— 提交页解析请求（multipart 字节流）
 *   2. GET  /v1/status/poll/{task}   —— 任务状态（pending|started|success|failure）
 *   3. GET  /v1/result/{task}        —— 结果获取（DoclingDocument JSON）
 *
 * 契约不依赖客户端与服务共享文件路径：本项目把单页 PDF 的**字节流**发给
 * 解析服务，并消费其返回的结构化内容（DoclingDocument JSON）。
 */

const CONVERT_OPTIONS = {
  // 仅需要结构化 JSON；图片以内嵌 data URI 随结果返回。
  to_formats: ['json'],
  image_export_mode: 'embedded',
};

export class DoclingServiceError extends Error {
  constructor(message, { status } = {}) {
    super(message);
    this.name = 'DoclingServiceError';
    this.status = status;
  }
}

/** 解析结果统一身份：对内容块做内容摘要，同一结果重复解析身份不变。 */
export function computeParseId(blocks) {
  return crypto.createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compactErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return [];
  return errors
    .map((e) => {
      if (typeof e === 'string') return e;
      const kind = e?.kind ? `${e.kind}: ` : '';
      return `${kind}${e?.message ?? e?.error ?? JSON.stringify(e)}`;
    })
    .filter(Boolean)
    .slice(0, 5);
}

/* ---------------- DoclingDocument → 内容块 ---------------- */

const PARAGRAPH_LABELS = new Set([
  'paragraph',
  'text',
  'caption',
  'footnote',
  'code',
  'formula',
  'key_value_item',
  'form_item',
  'checkbox_selected',
  'checkbox_unselected',
  'section_header_content',
]);

// 页眉页脚是版面装饰（Issue #35 区域树中的 furniture 层，含页码）。
const SKIP_LABELS = new Set(['page_header', 'page_footer', 'page_number']);
// Issue #35 区域分层：这些 Heron 类别属于 furniture 层（默认折叠展示）。
const FURNITURE_REGION_LABELS = new Set(['page_header', 'page_footer', 'page_number']);

/** docling bbox（l/t/r/b + coord_origin）→ 布局数据统一 bbox（coordOrigin 显式携带）。 */
function layoutBbox(bbox, pageNo) {
  if (!bbox || typeof bbox !== 'object') return null;
  const { l, t, r, b } = bbox;
  if (![l, t, r, b].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return { l, t, r, b, coordOrigin: bbox.coord_origin ?? null, pageNo };
}

/**
 * Issue #35 布局数据（readeva_layout → 页记录 layout 字段）：
 *
 * - `regions`：Heron 版面模型的**原始预测**（bbox/类别/置信度），后处理不覆盖；
 *   顺序沿用 Docling 阅读顺序（按 itemClusters 首现排序），未归属区域垫后；
 *   furniture 类别单独分层。每个区域通过 blockIds 关联其派生的内容块。
 * - `textUnits`：提取阶段行级文字单元（含自身 bbox 与区域归属 regionId）。正文
 *   区域来自版面后处理的格子归属；表格区域来自表格结构模型的 table_cells
 *   （逐格展示，保留行列与 bbox）。未归属文字 regionId 为 null，排在最后。
 *
 * parseId 只由 blocks 决定（保持译文绑定与成果包兼容）；旧解析记录无 layout
 * 字段，客户端以旧版块列表呈现并提示可重新解析。
 */
function buildLayout(raw, { pageNo, refToBlockIndex, tableCellsByRef }) {
  if (!raw || typeof raw !== 'object') return null;
  const rawRegions = Array.isArray(raw.regions) ? raw.regions : [];
  const cells = Array.isArray(raw.cells) ? raw.cells : [];
  const itemClusters = Array.isArray(raw.itemClusters) ? raw.itemClusters : [];

  // ref → 块 id；clusterId → 首个条目 ref（未归属单元反查归属块用）。
  const blockIdByRef = new Map();
  for (const [ref, index] of refToBlockIndex) {
    if (typeof ref === 'string' && !blockIdByRef.has(ref)) blockIdByRef.set(ref, `b${index}`);
  }
  const refByClusterId = new Map();
  for (const entry of itemClusters) {
    if (entry && typeof entry.ref === 'string' && !refByClusterId.has(entry.clusterId)) {
      refByClusterId.set(entry.clusterId, entry.ref);
    }
  }

  // 区域节点（原始预测），顺序 = 阅读顺序（itemClusters 首现）→ 未引用区域垫后。
  const regionByClusterId = new Map();
  const regions = [];
  for (const rawRegion of rawRegions) {
    if (!rawRegion || !Number.isInteger(rawRegion.clusterId)) continue;
    const region = {
      id: `r${rawRegion.clusterId}`,
      clusterId: rawRegion.clusterId,
      label: typeof rawRegion.label === 'string' ? rawRegion.label : '',
      confidence: typeof rawRegion.confidence === 'number' ? rawRegion.confidence : null,
      bbox: layoutBbox(rawRegion.bbox, pageNo),
      pageNo,
      layer: FURNITURE_REGION_LABELS.has(rawRegion.label) ? 'furniture' : 'body',
      blockIds: [],
    };
    regionByClusterId.set(region.clusterId, region);
    regions.push(region);
  }
  const orderedClusterIds = [];
  const blockIdsByClusterId = new Map();
  for (const entry of itemClusters) {
    const clusterId = entry?.clusterId;
    const region = regionByClusterId.get(clusterId);
    if (!region) continue;
    if (!orderedClusterIds.includes(clusterId)) orderedClusterIds.push(clusterId);
    const blockId = blockIdByRef.get(entry.ref);
    if (blockId) {
      const set = blockIdsByClusterId.get(clusterId) ?? new Set();
      set.add(blockId);
      blockIdsByClusterId.set(clusterId, set);
    }
  }
  const orderedRegions = [
    ...orderedClusterIds.map((clusterId) => regionByClusterId.get(clusterId)),
    ...regions.filter((region) => !orderedClusterIds.includes(region.clusterId)),
  ];
  for (const region of orderedRegions) {
    region.blockIds = [...(blockIdsByClusterId.get(region.clusterId) ?? [])];
  }

  // 表格区域的行级文字单元来自表格结构模型的 table_cells（带行列与 bbox）；
  // 这些 cluster 不再重复使用版面格子归属（避免同一文字出现两份单元）。
  const tableUnitsByClusterId = new Map();
  for (const [ref, tableCells] of tableCellsByRef) {
    const clusterId = itemClusters.find((entry) => entry?.ref === ref)?.clusterId;
    if (!regionByClusterId.has(clusterId)) continue;
    const list = tableUnitsByClusterId.get(clusterId) ?? [];
    for (const cell of tableCells) list.push({ ...cell, ref });
    tableUnitsByClusterId.set(clusterId, list);
  }

  let unitCounter = 0;
  const makeUnit = ({ text, bbox, regionId = null, blockId = null }) => ({
    id: `t${unitCounter++}`,
    text: typeof text === 'string' ? text : '',
    bbox: bbox ?? null,
    pageNo,
    regionId,
    blockId,
  });

  const unitsByRegionId = new Map();
  for (const region of orderedRegions) {
    const list = [];
    // 表格区域：先用 table_cells（按表格顺序）作为行级文字单元。
    for (const tableCell of tableUnitsByClusterId.get(region.clusterId) ?? []) {
      list.push(
        makeUnit({
          text: tableCell.text,
          bbox: tableCell.bbox,
          regionId: region.id,
          blockId: blockIdByRef.get(tableCell.ref) ?? null,
        }),
      );
    }
    unitsByRegionId.set(region.id, list);
  }
  const unassigned = [];
  for (const cell of cells) {
    if (!cell || typeof cell.text !== 'string' || !cell.text.trim()) continue;
    const region = regionByClusterId.get(cell.primaryClusterId);
    if (region) {
      if (tableUnitsByClusterId.has(region.clusterId)) continue; // 表格区域用 table_cells
      const unit = makeUnit({
        text: cell.text,
        bbox: layoutBbox(cell.bbox, pageNo),
        regionId: region.id,
        blockId: region.blockIds[0] ?? null,
      });
      unitsByRegionId.get(region.id).push(unit);
    } else {
      // 未归属文字：无原始区域可挂（如版面后处理创建的孤儿单元），排在最后。
      const ref = refByClusterId.get(cell.primaryClusterId);
      unassigned.push(
        makeUnit({
          text: cell.text,
          bbox: layoutBbox(cell.bbox, pageNo),
          regionId: null,
          blockId: ref ? (blockIdByRef.get(ref) ?? null) : null,
        }),
      );
    }
  }
  const textUnits = [
    ...orderedRegions.flatMap((region) => unitsByRegionId.get(region.id) ?? []),
    ...unassigned,
  ];
  if (regions.length === 0 && textUnits.length === 0) return null;
  return { regions: orderedRegions, textUnits };
}

function normalizeBbox(prov, fallbackPageNo) {
  const first = Array.isArray(prov) ? prov[0] : undefined;
  const bbox = first?.bbox;
  if (!bbox) return null;
  return {
    l: bbox.l,
    t: bbox.t,
    r: bbox.r,
    b: bbox.b,
    coordOrigin: bbox.coord_origin ?? null,
    // 解析按单页进行，结果统一按用户阅读页归档，页码以请求页为准。
    pageNo: fallbackPageNo,
  };
}

function cellText(cell, tableCells) {
  if (!cell) return '';
  if (cell.$ref) {
    // grid 里可能是引用（#/tables/N/data/table_cells/M）。
    const match = /table_cells\/(\d+)$/.exec(cell.$ref);
    if (match) cell = tableCells?.[Number(match[1])];
    else return '';
  }
  return typeof cell?.text === 'string' ? cell.text : '';
}

function normalizeTable(tableItem, pageNo) {
  const data = tableItem.data ?? {};
  const tableCells = data.table_cells ?? [];
  const grid = Array.isArray(data.grid) ? data.grid : [];
  const rows = grid.map((row) =>
    (Array.isArray(row) ? row : []).map((cell) => cellText(cell, tableCells)),
  );
  // grid 缺失时退化用 table_cells 的行列偏移拼装，保证内容仍可展示。
  if (rows.length === 0 && tableCells.length > 0) {
    for (const cell of tableCells) {
      const r = cell.start_row_offset_idx ?? 0;
      rows[r] ??= [];
      rows[r][cell.start_col_offset_idx ?? 0] = cellText(cell, tableCells);
    }
    for (let i = 0; i < rows.length; i += 1) {
      rows[i] ??= [];
    }
  }
  const firstRowCells = grid[0] ?? [];
  const columnHeader =
    firstRowCells.length > 0 &&
    firstRowCells.every((c) => !c.$ref && c?.column_header === true);
  return {
    kind: 'table',
    rows,
    columnHeader,
    bbox: normalizeBbox(tableItem.prov, pageNo),
  };
}

function normalizeImage(pictureItem, pageNo) {
  const image = pictureItem.image ?? {};
  let uri = typeof image.uri === 'string' ? image.uri : '';
  // 仅内嵌 data URI 或绝对 http(s) 资源能直接在浏览器展示；
  // 其余（如服务端本地路径）视为资源不可用，内容块仍然展示。
  if (!(uri.startsWith('data:') || /^https?:\/\//i.test(uri))) uri = undefined;
  const block = {
    kind: 'image',
    bbox: normalizeBbox(pictureItem.prov, pageNo),
  };
  if (uri) block.image = { uri, mimeType: image.mimetype ?? null };
  return block;
}

function makeBlock(index, block) {
  return { id: `b${index}`, order: index, ...block, bbox: block.bbox ?? null };
}

/**
 * 把 DoclingDocument JSON 规范化为按阅读顺序排列的内容块列表。
 * 每块保留解析提供的结构、文字、资源及可用位置；缺少位置不阻止展示。
 */
export function normalizeDoclingDocument(doc, { pageNo }) {
  if (!doc || typeof doc !== 'object') {
    throw new DoclingServiceError('docling result has no document body');
  }
  const texts = Array.isArray(doc.texts) ? doc.texts : [];
  const tables = Array.isArray(doc.tables) ? doc.tables : [];
  const pictures = Array.isArray(doc.pictures) ? doc.pictures : [];
  const groups = Array.isArray(doc.groups) ? doc.groups : [];

  const byRef = (ref) => {
    if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
    const path = ref.slice(2).split('/');
    const kind = path[0];
    const index = Number(path[1]);
    if (!Number.isInteger(index)) return undefined;
    if (kind === 'texts') return texts[index];
    if (kind === 'tables') return tables[index];
    if (kind === 'pictures') return pictures[index];
    if (kind === 'groups') return groups[index];
    return undefined;
  };

  const toTextBlock = (item, pageNo_) => {
    const text = typeof item.text === 'string' ? item.text : '';
    const label = item.label;
    const bbox = normalizeBbox(item.prov, pageNo_);
    if (label === 'title') return { kind: 'heading', level: 1, text, bbox };
    if (label === 'section_header') return { kind: 'heading', level: 2, text, bbox };
    return { kind: 'paragraph', text, bbox };
  };

  const blocks = [];
  // Issue #35 布局构建辅助：条目 ref → 块下标（块 id 在收尾按序号生成）；
  // 表格条目的底层单元格（text/bbox/行列）按 ref 收集，供表格区域行级展示。
  const refToBlockIndex = new Map();
  const tableCellsByRef = new Map();
  const recordRef = (ref, blockIndex) => {
    if (typeof ref !== 'string' || !Number.isInteger(blockIndex)) return;
    // 同一 ref 只映射首个块（重复条目不重复归属）。
    if (!refToBlockIndex.has(ref)) refToBlockIndex.set(ref, blockIndex);
  };
  const recordTableCells = (ref, item) => {
    if (typeof ref !== 'string') return;
    const data = item?.data ?? {};
    const cells = Array.isArray(data.table_cells) ? data.table_cells : [];
    const list = [];
    for (const cell of cells) {
      const text = typeof cell?.text === 'string' ? cell.text : '';
      if (!text.trim()) continue;
      const bbox = cell?.bbox ?? null;
      list.push({
        text,
        bbox:
          bbox && [bbox.l, bbox.t, bbox.r, bbox.b].every(
            (v) => typeof v === 'number' && Number.isFinite(v),
          )
            ? {
                l: bbox.l,
                t: bbox.t,
                r: bbox.r,
                b: bbox.b,
                coordOrigin: bbox.coord_origin ?? null,
                pageNo,
              }
            : null,
        row: Number.isInteger(cell?.start_row_offset_idx) ? cell.start_row_offset_idx : null,
        col: Number.isInteger(cell?.start_col_offset_idx) ? cell.start_col_offset_idx : null,
      });
    }
    if (list.length > 0) tableCellsByRef.set(ref, list);
  };

  // 相邻 list_item 合并为一个列表块（Docling 列表有时通过 list 组、有时平铺）。
  let pendingList = null;
  const flushList = () => {
    if (pendingList) {
      // 列表块落序号（其未来下标就是当前 blocks.length），关联条目 ref 后
      // 以干净对象入 blocks（refIds 等辅助字段不入盘，保证 parseId 稳定）。
      const { refIds, ...listBlock } = pendingList;
      for (const ref of refIds) recordRef(ref, blocks.length);
      blocks.push(listBlock);
      pendingList = null;
    }
  };
  const pushListItem = (item, ref) => {
    const ordered = item.enumerated === true;
    if (!pendingList || pendingList.ordered !== ordered) {
      flushList();
      pendingList = { kind: 'list', ordered, items: [], bbox: null, refIds: [] };
    }
    if (typeof ref === 'string') pendingList.refIds.push(ref);
    // 列表块的位置取首个有位置信息的列表项。
    if (!pendingList.bbox) pendingList.bbox = normalizeBbox(item.prov, pageNo);
    pendingList.items.push(typeof item.text === 'string' ? item.text : '');
  };

  const walkChildren = (children, pageNo_) => {
    for (const child of children ?? []) {
      const ref = typeof child?.$ref === 'string' ? child.$ref : null;
      const item = byRef(ref) ?? child;
      if (!item || typeof item !== 'object') continue;
      if (item.content_layer === 'furniture') continue;
      const label = item.label;
      if (SKIP_LABELS.has(label)) continue;
      if (label === 'list_item') {
        pushListItem(item, ref);
        continue;
      }
      if (label === 'list' || label === 'section' || label === 'group') {
        // list 组：其子项为 list_item 文本。
        walkChildren(item.children, pageNo_);
        continue;
      }
      flushList();
      let block;
      if (label === 'table') block = normalizeTable(item, pageNo_);
      else if (label === 'picture') block = normalizeImage(item, pageNo_);
      else if (PARAGRAPH_LABELS.has(label) || typeof item.text === 'string') {
        block = toTextBlock(item, pageNo_);
      } else {
        // 无对应内容块的条目（如目录表 document_index）：块行为保持既有契约不变，
        // 但仍收集其底层单元格供区域树的行级展示。
        if (label === 'document_index') recordTableCells(ref, item);
        continue;
      }
      // 块与条目 ref 关联（区域归属用）；flushList 已先执行，下标即即将入块的序号。
      recordRef(ref, blocks.length);
      if (label === 'table') recordTableCells(ref, item);
      blocks.push(block);
    }
  };

  const bodyChildren = doc.body?.children;
  if (Array.isArray(bodyChildren) && bodyChildren.length > 0) {
    walkChildren(bodyChildren, pageNo);
  } else {
    // 退化：body 缺失时按容器数组顺序拼接，保证内容仍可展示。
    for (const item of [...texts, ...tables, ...pictures]) {
      if (item?.content_layer === 'furniture' || SKIP_LABELS.has(item?.label)) continue;
      if (item.label === 'list_item') pushListItem(item);
      else if (item.label === 'table') {
        flushList();
        blocks.push(normalizeTable(item, pageNo));
      } else if (item.label === 'picture') {
        flushList();
        blocks.push(normalizeImage(item, pageNo));
      } else {
        flushList();
        blocks.push(toTextBlock(item, pageNo));
      }
    }
  }
  flushList();

  const blocksWithIds = blocks.map((block, index) => makeBlock(index, block));
  // Issue #35 布局数据：Heron 原始区域 + 行级文字单元 + 区域归属。
  // 无 readeva_layout（旧解析服务/远端 docling-serve）返回 null，客户端回退旧版块列表。
  let layout = null;
  try {
    layout = buildLayout(doc.readeva_layout, { pageNo, refToBlockIndex, tableCellsByRef });
  } catch {
    layout = null; // 布局数据损坏不阻断解析成果（块列表照常可用）。
  }
  return { blocks: blocksWithIds, parseId: computeParseId(blocksWithIds), layout };
}

/* ---------------- 服务适配客户端 ---------------- */

/**
 * Docling 服务客户端：提交单页字节流、轮询任务状态、获取并规范化结果。
 */
export class DoclingAdapter {
  constructor({ baseUrl, pollIntervalMs = 500, timeoutMs = 300_000, fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async requestJson(url, options = {}, context) {
    let response;
    try {
      response = await this.fetchImpl(url, options);
    } catch (err) {
      throw new DoclingServiceError(`docling service unreachable (${context}): ${err.message}`);
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new DoclingServiceError(
        `docling service ${context} failed: HTTP ${response.status} ${bodyText.slice(0, 300)}`,
        { status: response.status },
      );
    }
    try {
      return await response.json();
    } catch (err) {
      throw new DoclingServiceError(`docling service ${context} returned invalid JSON: ${err.message}`);
    }
  }

  /** 提交单页 PDF 字节流，返回 { taskId }。 */
  async submitPage(pageBytes, { filename }) {
    const form = new FormData();
    form.append('files', new Blob([pageBytes], { type: 'application/pdf' }), filename);
    for (const [key, value] of Object.entries(CONVERT_OPTIONS)) {
      form.append(key, value);
    }
    const task = await this.requestJson(
      `${this.baseUrl}/v1/convert/file/async`,
      { method: 'POST', body: form },
      'submit',
    );
    if (!task?.task_id) {
      throw new DoclingServiceError('docling service submit response missing task_id');
    }
    return { taskId: task.task_id };
  }

  async pollTask(taskId) {
    const task = await this.requestJson(
      `${this.baseUrl}/v1/status/poll/${encodeURIComponent(taskId)}`,
      { method: 'GET' },
      'status poll',
    );
    return task?.task_status;
  }

  async fetchResult(taskId) {
    return this.requestJson(
      `${this.baseUrl}/v1/result/${encodeURIComponent(taskId)}`,
      { method: 'GET' },
      'result fetch',
    );
  }

  /**
   * 解析一页：提交 → 轮询 → 取结果 → 规范化。
   * 返回 { blocks, parseId, errors }；服务失败抛 DoclingServiceError。
   */
  async parsePage(pageBytes, { filename, pageNo }) {
    const { taskId } = await this.submitPage(pageBytes, { filename });
    const deadline = Date.now() + this.timeoutMs;
    let taskStatus = 'pending';
    while (taskStatus !== 'success' && taskStatus !== 'failure') {
      if (Date.now() > deadline) {
        throw new DoclingServiceError(`docling parse timed out after ${this.timeoutMs}ms`);
      }
      await delay(this.pollIntervalMs);
      taskStatus = await this.pollTask(taskId);
    }
    if (taskStatus === 'failure') {
      // 任务失败时结果接口可能仍带原因；尽力读取后抛错。
      let reason = 'docling task failed';
      try {
        const result = await this.fetchResult(taskId);
        reason = compactErrors(result?.errors)[0] ?? reason;
      } catch {
        /* 保留默认原因 */
      }
      throw new DoclingServiceError(reason);
    }
    const result = await this.fetchResult(taskId);
    const errors = compactErrors(result?.errors);
    const jsonContent = result?.document?.json_content;
    if (!jsonContent) {
      throw new DoclingServiceError('docling result missing json_content');
    }
    const { blocks, parseId, layout } = normalizeDoclingDocument(jsonContent, { pageNo });
    return { blocks, parseId, layout, errors };
  }
}

/** 从整本 PDF 字节流中抽取单页（内容寻址副本在服务端本地读取，不依赖共享路径）。 */
export async function extractPage(pdfBytes, pageNo) {
  try {
    const source = await PDFDocument.load(pdfBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    const pageCount = source.getPageCount();
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > pageCount) {
      throw new Error(`page ${pageNo} out of range (1..${pageCount})`);
    }
    const single = await PDFDocument.create();
    // 固定元数据时间，保证同一页抽取出的字节确定（可校验、可缓存身份）。
    single.setCreationDate(new Date(0));
    single.setModificationDate(new Date(0));
    // copyPages 必须在目标文档上调用（pdf-lib 跨文档复制规则）。
    const [copied] = await single.copyPages(source, [pageNo - 1]);
    single.addPage(copied);
    const bytes = await single.save();
    return { bytes, pageCount };
  } catch (err) {
    throw new DoclingServiceError(`page extraction failed: ${err.message}`);
  }
}

/**
 * 按页抽取器（Issue #6 执行路径归口）：整本 PDF 只解析一次并按文档缓存，页间复用。
 *
 * 原实现每页都 `readPdf` 全量读盘 + `PDFDocument.load` 整本解析，与「客户端退出后
 * 运行中的页继续跑完」叠加时浪费严重；缓存后同一文档的多页任务共享一次解析，
 * 文档不再有排队/运行中任务时由调度器 `release` 回收内存。
 */
export class PageExtractor {
  constructor({ library }) {
    this.library = library;
    /** docId -> Promise<PDFDocument>：整本 PDF 只解析一次，跨页复用。 */
    this.documents = new Map();
  }

  /** 取文档的解析后 PDFDocument（整本只解析一次；加载失败不缓存拒绝态）。 */
  getDocument(docId) {
    const cached = this.documents.get(docId);
    if (cached) {
      return cached.catch((err) => {
        this.documents.delete(docId);
        throw err;
      });
    }
    const loading = (async () => {
      if (!this.library.hasPdf(docId)) {
        throw new DoclingServiceError('document pdf missing');
      }
      const pdfBytes = await this.library.readPdf(docId);
      try {
        return await PDFDocument.load(pdfBytes, {
          ignoreEncryption: true,
          updateMetadata: false,
        });
      } catch (err) {
        throw new DoclingServiceError(`page extraction failed: ${err.message}`);
      }
    })().catch((err) => {
      this.documents.delete(docId);
      throw err;
    });
    this.documents.set(docId, loading);
    return loading;
  }

  /** 抽取单页字节流（固定元数据保证字节确定）；同一文档整本只解析一次。 */
  async extractPage(docId, pageNo) {
    const source = await this.getDocument(docId);
    const pageCount = source.getPageCount();
    if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > pageCount) {
      throw new DoclingServiceError(`page ${pageNo} out of range (1..${pageCount})`);
    }
    const single = await PDFDocument.create();
    single.setCreationDate(new Date(0));
    single.setModificationDate(new Date(0));
    const [copied] = await single.copyPages(source, [pageNo - 1]);
    single.addPage(copied);
    return { bytes: await single.save(), pageCount };
  }

  /** 释放文档缓存（队列排空 / 会话到期时调用，回收内存）。 */
  release(docId) {
    this.documents.delete(docId);
  }
}
