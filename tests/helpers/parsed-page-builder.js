/**
 * 内联解析页构造器（Issue #70）：测试在用例旁声明块与区域关系，输出既有
 * Docling 解析 mock（tests/helpers/mock-docling.js 的 byPage）可直接消费的
 * DoclingDocument JSON，替代对不透明静态 fixture 的猜测。
 *
 * 首版只覆盖阅读器 E2E 迁移实际需要的结构（word-notes）：
 * - 块：heading（标题）/ paragraph（段落）；每块自动补齐编号（self_ref/body 引用）
 *   与确定性默认坐标（A4 点距、自上而下堆叠）；
 * - 显式无坐标：position: null 生成 prov 为空的条目（缺失位置样例）；
 * - 区域声明：regions 数组，声明顺序即区域编号（r<下标>）与阅读顺序；
 *   regions 内 blocks 引用块下标，区域归属由声明直接表达；省略 regions 即输出
 *   无 readeva_layout 的旧版块列表形态；
 * - 输出经 server/docling.js 的既有规范化链路：parseId 只由 blocks 决定，
 *   相同声明重复解析身份不变。
 *
 * 不支持的解析格式（列表/表格/图片/furniture 等）按触碰时增量扩展（Issue #70
 * Out of Scope：不为尚无测试需求的全部解析格式预建通用框架）。
 */

/** A4 点距（与既有 fixture 一致），默认坐标系 TOPLEFT。 */
export const DEFAULT_PAGE_SIZE = { width: 595.28, height: 841.89 };

const BLOCK_LABELS = { heading: 'title', paragraph: 'paragraph' };
const BLOCK_HEIGHT = { heading: 30, paragraph: 60 };
const DEFAULT_LEFT = 56;

/**
 * 构造单页 DoclingDocument JSON。
 *
 * @param {object} options
 * @param {Array<{type: 'heading'|'paragraph', text: string,
 *   position?: {l:number,t:number,r:number,b:number,coordOrigin?:string}|null}>} options.blocks
 *     块声明（数组顺序 = 阅读顺序）；position 缺省为确定性默认坐标，null 显式无坐标。
 * @param {Array<{label?: string, confidence?: number, blocks: number[]}>} [options.regions]
 *     区域声明（声明顺序 = 区域编号与阅读顺序）；省略输出旧版块列表形态。
 * @param {string} [options.name] 文档名称（仅元信息）。
 * @param {{width: number, height: number}} [options.pageSize] 页面点尺寸（默认 A4）。
 * @returns DoclingDocument JSON（含可选 readeva_layout），可直接传给解析 mock。
 */
export function makeParsedPage({
  blocks = [],
  regions,
  name = 'readeva-inline-page',
  pageSize = DEFAULT_PAGE_SIZE,
} = {}) {
  assertBlocks(blocks);
  if (regions !== undefined) assertRegions(regions, blocks);

  // 坐标解析：显式 position 优先；缺省自上而下确定性堆叠；null = 显式无坐标。
  const boxByIndex = new Map();
  let cursor = 40;
  const right = Number.isFinite(pageSize?.width) ? pageSize.width - 55 : 540;
  for (const [index, block] of blocks.entries()) {
    if (block.position === null) continue;
    if (block.position && typeof block.position === 'object') {
      boxByIndex.set(index, normalizeBox(block.position));
      continue;
    }
    const height = BLOCK_HEIGHT[block.type];
    boxByIndex.set(index, {
      l: DEFAULT_LEFT,
      t: cursor,
      r: right,
      b: cursor + height,
      coordOrigin: 'TOPLEFT',
    });
    cursor += height + 20;
  }

  const texts = blocks.map((block, index) => ({
    self_ref: `#/texts/${index}`,
    label: BLOCK_LABELS[block.type],
    prov: boxByIndex.has(index)
      ? [
          {
            page_no: 1,
            bbox: toDoclingBbox(boxByIndex.get(index)),
            charspan: [0, block.text.length],
          },
        ]
      : [],
    text: block.text,
  }));

  const doc = {
    schema_name: 'DoclingDocument',
    version: '1.2.0',
    name,
    body: {
      self_ref: '#/body',
      children: texts.map((text) => ({ $ref: text.self_ref })),
      content_layer: 'body',
      name: '_root_',
      label: 'unspecified',
    },
    groups: [],
    texts,
    pictures: [],
    tables: [],
    pages: {
      1: { page_no: 1, size: { width: pageSize.width, height: pageSize.height } },
    },
  };

  if (regions) doc.readeva_layout = buildLayout(blocks, regions, boxByIndex);
  return doc;
}

function assertBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new TypeError('makeParsedPage: blocks 必须是非空数组');
  }
  for (const [index, block] of blocks.entries()) {
    if (!block || typeof block !== 'object') {
      throw new TypeError(`makeParsedPage: blocks[${index}] 必须是对象`);
    }
    if (!(block.type in BLOCK_LABELS)) {
      throw new TypeError(
        `makeParsedPage: blocks[${index}].type 不支持「${block.type}」（首版仅支持 heading/paragraph）`,
      );
    }
    if (typeof block.text !== 'string' || block.text.trim() === '') {
      throw new TypeError(`makeParsedPage: blocks[${index}].text 必须是非空字符串`);
    }
    const { position } = block;
    if (position === undefined || position === null) continue;
    if (typeof position !== 'object') {
      throw new TypeError(`makeParsedPage: blocks[${index}].position 必须是坐标对象或 null（显式无坐标）`);
    }
    for (const key of ['l', 't', 'r', 'b']) {
      if (!Number.isFinite(position[key])) {
        throw new TypeError(`makeParsedPage: blocks[${index}].position.${key} 必须是有限数字`);
      }
    }
  }
}

function assertRegions(regions, blocks) {
  if (!Array.isArray(regions) || regions.length === 0) {
    throw new TypeError('makeParsedPage: regions 必须是非空数组（省略该字段输出旧版块列表形态）');
  }
  const owner = new Map();
  for (const [index, region] of regions.entries()) {
    if (!region || typeof region !== 'object') {
      throw new TypeError(`makeParsedPage: regions[${index}] 必须是对象`);
    }
    if (!Array.isArray(region.blocks) || region.blocks.length === 0) {
      throw new TypeError(`makeParsedPage: regions[${index}].blocks 必须是非空的块下标数组`);
    }
    for (const blockIndex of region.blocks) {
      if (!Number.isInteger(blockIndex) || blockIndex < 0 || blockIndex >= blocks.length) {
        throw new TypeError(
          `makeParsedPage: regions[${index}].blocks 引用越界（${blockIndex}，共 ${blocks.length} 块）`,
        );
      }
      if (owner.has(blockIndex)) {
        throw new TypeError(
          `makeParsedPage: 块 ${blockIndex} 被多个区域引用（regions[${owner.get(blockIndex)}] 与 regions[${index}]）`,
        );
      }
      owner.set(blockIndex, index);
    }
  }
}

function normalizeBox(position) {
  return {
    l: position.l,
    t: position.t,
    r: position.r,
    b: position.b,
    coordOrigin: position.coordOrigin ?? 'TOPLEFT',
  };
}

function toDoclingBbox(box) {
  return { l: box.l, t: box.t, r: box.r, b: box.b, coord_origin: box.coordOrigin };
}

/** 区域 bbox 缺省 = 成员块 bbox 的并集（成员全部无坐标时区域同样无坐标）。 */
function unionBox(indices, boxByIndex) {
  const boxes = indices.map((index) => boxByIndex.get(index)).filter(Boolean);
  if (boxes.length === 0) return null;
  return {
    l: Math.min(...boxes.map((b) => b.l)),
    t: Math.min(...boxes.map((b) => b.t)),
    r: Math.max(...boxes.map((b) => b.r)),
    b: Math.max(...boxes.map((b) => b.b)),
    coordOrigin: boxes[0].coordOrigin,
  };
}

function buildLayout(blocks, regions, boxByIndex) {
  const regionIndexByBlock = new Map();
  for (const [index, region] of regions.entries()) {
    for (const blockIndex of region.blocks) regionIndexByBlock.set(blockIndex, index);
  }

  return {
    regions: regions.map((region, index) => ({
      clusterId: index,
      pageNo: 1,
      label: typeof region.label === 'string' ? region.label : 'text',
      confidence: typeof region.confidence === 'number' ? region.confidence : 0.9,
      bbox: unionBox(region.blocks, boxByIndex) ? toDoclingBbox(unionBox(region.blocks, boxByIndex)) : null,
    })),
    cells: blocks.map((block, index) => ({
      index,
      pageNo: 1,
      text: block.text,
      bbox: boxByIndex.has(index) ? toDoclingBbox(boxByIndex.get(index)) : null,
      confidence: 1,
      primaryClusterId: regionIndexByBlock.has(index) ? regionIndexByBlock.get(index) : null,
    })),
    itemClusters: blocks
      .filter((_, index) => regionIndexByBlock.has(index))
      .map((_, orderedIndex) => {
        const blockIndex = [...regionIndexByBlock.keys()][orderedIndex];
        return { ref: `#/texts/${blockIndex}`, clusterId: regionIndexByBlock.get(blockIndex) };
      }),
  };
}
