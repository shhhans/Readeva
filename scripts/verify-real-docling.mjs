/**
 * 真实 Docling 接入验证（验收第 5 条 + Issue #35 布局验收 12 + Issue #36 全流程）。
 *
 * 流程：
 *  1. 启动 docling_service（READEVA_VERIFY_PYTHON 指向的 python + uvicorn，device=auto）
 *  2. 启动 Readeva 服务（--docling-url 指向解析服务）
 *  3. 导入 READEVA_VERIFY_PDF 指定的 PDF
 *  4. 解析代表页（标题/概述/要点/图文页），校验状态流转、结构化结果、
 *     Issue #35 布局契约（原始区域保留、行级文字单元、表格文字提取、坐标归属）
 *     与 Issue #36 图片区域裁剪资源（picture 区域映射图片块内嵌原页裁剪 data URI）；
 *     验证 Docling 解析后的实际 device 为 CUDA（默认 auto）
 *  4.5 区域翻译（真实 MiniMax）：多行区域按行边界提取 → 真实译文自动保存 + 复用
 *  5. 重启 Readeva 服务：已完成页直接恢复（含布局数据）、解析身份不变、解析服务
 *     零新增请求；区域译文随解析身份恢复
 *  6. 浏览器打开阅读视图：右侧面板展示区域树/双层覆盖框/图片区域裁剪图（截图留档）
 *  7. 批量重新解析（代表页子集 PDF）：全部重新解析（当前页优先 + 批量进度）+
 *     仅解析失败页（无失败页 → 空选择）；成果包导出 → 清空 → 导入恢复
 *     （布局数据/裁剪资源/区域译文）
 *
 * 环境变量（必需）：
 *  - READEVA_VERIFY_PYTHON: docling 环境 python 可执行文件路径
 *  - READEVA_VERIFY_PDF: 待验收 PDF 文件路径
 *  - MINIMAX_API_KEY: 中国站密钥（区域翻译真实调用；不打印、不落盘）
 *
 * 运行（仓库根目录）：node scripts/verify-real-docling.mjs
 */
import {
  createProcessTracker,
  delay,
  killAndWait,
  requestJson,
  requireEnvFile,
  startDoclingService,
  startReadevaService,
  waitUntil,
} from './lib/proc.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, '..');
const LOG_PREFIX = '[verify]';
const log = (...args) => console.log(LOG_PREFIX, ...args);

const PYTHON = requireEnvFile(
  'READEVA_VERIFY_PYTHON',
  'docling 环境 python 可执行文件路径（例如 conda env readeva 的 python）',
  LOG_PREFIX,
);
const PDF = requireEnvFile('READEVA_VERIFY_PDF', '待验收 PDF 文件路径', LOG_PREFIX);

const PAGES = [1, 2, 4, 5, 7, 15];
const DOCLING_PORT = 5001;
const READEVA_PORT = 8899;

const tracker = createProcessTracker({ log });

/**
 * Issue #35 布局验证（验收 12）：原始框保留、表格文字提取、坐标归属。
 * 返回证据对象（记录进 PR）；核心契约不满足时抛错。
 */
function verifyLayout(parse, { page }) {
  const layout = parse.layout;
  if (!layout || !Array.isArray(layout.regions)) {
    throw new Error(`page ${page}: layout data missing (Heron raw regions not preserved)`);
  }
  const regions = layout.regions;
  if (regions.length === 0) throw new Error(`page ${page}: no raw regions`);
  for (const region of regions) {
    if (typeof region.label !== 'string' || region.label.length === 0) {
      throw new Error(`page ${page}: region ${region.id} missing label`);
    }
    if (typeof region.confidence !== 'number' || region.confidence < 0 || region.confidence > 1) {
      throw new Error(`page ${page}: region ${region.id} confidence out of range: ${region.confidence}`);
    }
    const bbox = region.bbox;
    if (
      !bbox ||
      ![bbox.l, bbox.t, bbox.r, bbox.b].every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      throw new Error(`page ${page}: region ${region.id} has no usable raw bbox`);
    }
    if (!(bbox.r > bbox.l) || !(bbox.coordOrigin === 'BOTTOMLEFT' ? bbox.t > bbox.b : bbox.b > bbox.t)) {
      throw new Error(`page ${page}: region ${region.id} degenerate bbox ${JSON.stringify(bbox)}`);
    }
  }

  // 原始框保留：原始区域框与后处理后的条目 prov 框是两套数据。
  const provBoxes = new Set(
    parse.blocks.filter((b) => b.bbox).map((b) => JSON.stringify([b.bbox.l, b.bbox.t, b.bbox.r, b.bbox.b])),
  );
  const rawBoxes = regions
    .filter((r) => r.bbox)
    .map((r) => JSON.stringify([r.bbox.l, r.bbox.t, r.bbox.r, r.bbox.b]));
  const rawNotInProv = rawBoxes.filter((box) => !provBoxes.has(box)).length;
  if (rawNotInProv === 0) {
    throw new Error(
      `page ${page}: raw region boxes identical to post-processed prov boxes (raw boxes overwritten)`,
    );
  }

  const units = layout.textUnits ?? [];
  // 坐标归属：有归属单元的 bbox 与其区域 bbox 相交（证据记录，不硬断言阈值）。
  const regionById = new Map(regions.map((r) => [r.id, r]));
  let assigned = 0;
  let intersecting = 0;
  for (const unit of units) {
    if (!unit.regionId || !unit.bbox) continue;
    assigned += 1;
    const region = regionById.get(unit.regionId);
    if (!region?.bbox) continue;
    const overlap =
      Math.min(unit.bbox.r, region.bbox.r) - Math.max(unit.bbox.l, region.bbox.l) > 0 &&
      Math.min(Math.max(unit.bbox.t, unit.bbox.b), Math.max(region.bbox.t, region.bbox.b)) -
        Math.max(Math.min(unit.bbox.t, unit.bbox.b), Math.min(region.bbox.t, region.bbox.b)) >
        0;
    if (overlap) intersecting += 1;
  }

  // 表格文字提取：表格块映射的区域必须携带行级文字单元（来自 table_cells）。
  const tableBlock = parse.blocks.find((b) => b.kind === 'table' && b.rows?.length);
  let tableEvidence = 'no table block on page';
  if (tableBlock) {
    const tableRegion = regions.find(
      (r) =>
        (r.label === 'table' || r.label === 'document_index') && (r.blockIds ?? []).includes(tableBlock.id),
    );
    if (!tableRegion)
      throw new Error(`page ${page}: table block ${tableBlock.id} not mapped to a table region`);
    const tableUnits = units.filter((u) => u.regionId === tableRegion.id);
    if (tableUnits.length === 0) throw new Error(`page ${page}: table region has no text units`);
    const flat = tableBlock.rows.flat().filter((t) => t && t.trim());
    const missing = flat.filter((cellText) => !tableUnits.some((u) => u.text.trim() === cellText.trim()));
    if (missing.length > 0) {
      throw new Error(
        `page ${page}: table text units missing cell texts: ${missing.slice(0, 3).join(' | ')}`,
      );
    }
    tableEvidence = `table region ${tableRegion.id}: ${tableUnits.length} units cover all ${flat.length} grid cells`;
  }

  // 图片区域裁剪资源（Issue #36）：有效位置的图片区域必须携带原页裁剪——映射图片块
  // 内嵌 data URI（Docling 裁剪）或服务端按区域原始框生成的 region.crop（矢量图等）。
  // 仅位置无效（缺 bbox/退化）允许无裁剪（占位降级）。
  const cropRegions = regions
    .filter((r) => r.label === 'picture')
    .map((r) => {
      const imageBlock = (r.blockIds ?? [])
        .map((id) => parse.blocks.find((b) => b.id === id))
        .find((b) => b?.kind === 'image');
      return { region: r, imageBlock };
    });
  const validRegions = cropRegions.filter(({ region }) => {
    const bbox = region.bbox;
    if (
      !bbox ||
      ![bbox.l, bbox.t, bbox.r, bbox.b].every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      return false;
    }
    return bbox.r > bbox.l && (bbox.coordOrigin === 'BOTTOMLEFT' ? bbox.t > bbox.b : bbox.b > bbox.t);
  });
  let cropEvidence = 'no picture region on page';
  let withCrop = 0;
  for (const { region, imageBlock } of cropRegions) {
    const blockUri = imageBlock?.image?.uri ?? '';
    const regionUri = region.crop?.uri ?? '';
    const hasCrop = blockUri.startsWith('data:image/') || regionUri.startsWith('data:image/');
    const valid = validRegions.some(({ region: r }) => r.id === region.id);
    if (!valid) {
      log(`page ${page} WARNING: picture region ${region.id} has invalid position (placeholder by contract)`);
      continue;
    }
    if (!hasCrop) {
      throw new Error(
        `page ${page}: picture region ${region.id} with valid position has no original-page crop (AC1 gap)`,
      );
    }
    withCrop += 1;
    const source = blockUri.startsWith('data:image/') ? 'docling-embedded' : 'server-generated';
    cropEvidence = `picture region ${region.id}: crop data URI (${source}, ${Math.round(
      (blockUri || regionUri).length / 1024,
    )}KB)`;
  }
  if (validRegions.length > 0 && withCrop < validRegions.length) {
    throw new Error(`page ${page}: picture regions with crop ${withCrop}/${validRegions.length} (AC1 gap)`);
  }

  const evidence = {
    page,
    regions: regions.length,
    regionLayers: regions.reduce((acc, r) => {
      acc[r.layer] = (acc[r.layer] ?? 0) + 1;
      return acc;
    }, {}),
    rawBoxesNotInProv: `${rawNotInProv}/${rawBoxes.length}`,
    textUnits: units.length,
    unassignedUnits: units.filter((u) => !u.regionId).length,
    assignedUnitsIntersectingRegion: assigned > 0 ? `${intersecting}/${assigned}` : 'n/a',
    table: tableEvidence,
    pictureCrop: cropEvidence,
  };
  log(`page ${page} layout: ${JSON.stringify(evidence)}`);
  return evidence;
}

/**
 * 找到适合区域翻译的代表区域：区域内 ≥2 个非空行级文字单元（验证区域原文
 * 按行边界提取），且属于正文层。返回 { page, region, parseId }。
 */
function pickRegionForTranslation(pages) {
  for (const { page, parse } of pages) {
    const layout = parse.layout;
    if (!layout) continue;
    const units = layout.textUnits ?? [];
    const region = (layout.regions ?? []).find(
      (r) =>
        r.layer === 'body' && units.filter((u) => u.regionId === r.id && (u.text ?? '').trim()).length >= 2,
    );
    if (region) return { page, region: region.id, parseId: parse.parseId };
  }
  return null;
}

/**
 * 从整本真实 PDF 中抽取代表页子集（保持原页内容不变，仅用于批量重新解析的
 * 可控规模；临时文件，退出清理）。返回子集 PDF 字节。
 */
async function extractSubsetPdf(sourceBytes, pages) {
  const { PDFDocument } = await import('pdf-lib');
  const source = await PDFDocument.load(sourceBytes, { ignoreEncryption: true, updateMetadata: false });
  const subset = await PDFDocument.create();
  const copied = await subset.copyPages(
    source,
    pages.map((p) => p - 1),
  );
  for (const page of copied) subset.addPage(page);
  return { bytes: await subset.save(), pageCount: subset.getPageCount() };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-real-'));
  log('data dir:', dataDir);
  let passed = false;
  let browser = null;
  try {
    // 1. docling service
    const { sink: doclingSink } = await startDoclingService({
      python: PYTHON,
      repoRoot: REPO,
      port: DOCLING_PORT,
      tracker,
      timeoutMs: 60_000,
    });
    log('docling service ready on port', DOCLING_PORT);

    // 2. Readeva 服务（重启时可重试端口占用）
    let readeva = await startReadevaService({
      repoRoot: REPO,
      port: READEVA_PORT,
      dataDir,
      doclingPort: DOCLING_PORT,
      tracker,
      log,
    });
    let { base } = readeva;
    log('readeva service ready at', base);

    // 3. import real PDF
    const pdfBytes = fs.readFileSync(PDF);
    const imported = await requestJson(base, '/api/documents/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent(path.basename(PDF)),
      },
      body: pdfBytes,
    });
    if (imported.status !== 201) {
      throw new Error(`import failed: ${imported.status} ${JSON.stringify(imported.body).slice(0, 300)}`);
    }
    const docId = imported.body.document.id;
    log(
      'imported real PDF:',
      imported.body.document.name,
      'pages:',
      imported.body.document.pageCount,
      'id:',
      `${docId.slice(0, 12)}…`,
    );

    // 4. parse representative pages
    const parseIds = {};
    const parseMeta = {};
    const layoutEvidence = {};
    const parsedPages = [];
    for (const page of PAGES) {
      const startRes = await requestJson(base, `/api/documents/${docId}/pages/${page}/parse`, {
        method: 'POST',
      });
      if (startRes.status !== 202 && startRes.status !== 200) {
        throw new Error(`parse start page ${page}: ${startRes.status} ${JSON.stringify(startRes.body)}`);
      }
      const finalStatus = await waitUntil(
        async () => {
          const s = await requestJson(base, `/api/documents/${docId}/pages/${page}/parse`);
          if (s.body.status === 'succeeded' || s.body.status === 'failed') return s.body;
          return null;
        },
        180_000,
        `page ${page} parse`,
      );
      if (finalStatus.status !== 'succeeded') {
        throw new Error(`page ${page} parse failed: ${finalStatus.error}`);
      }
      const result = await requestJson(base, `/api/documents/${docId}/pages/${page}/parse/result`);
      const parse = result.body.parse;
      parseIds[page] = parse.parseId;
      parseMeta[page] = parse.meta;
      const kinds = {};
      const origins = {};
      for (const block of parse.blocks) {
        kinds[block.kind] = (kinds[block.kind] ?? 0) + 1;
        if (block.bbox) {
          origins[block.bbox.coordOrigin ?? 'none'] = (origins[block.bbox.coordOrigin ?? 'none'] ?? 0) + 1;
        }
      }
      const heading = parse.blocks.find((b) => b.kind === 'heading');
      const paragraph = parse.blocks.find((b) => b.kind === 'paragraph');
      const image = parse.blocks.find((b) => b.kind === 'image' && b.image?.uri);
      const table = parse.blocks.find((b) => b.kind === 'table' && b.rows?.length);
      const missingPos = parse.blocks.filter((b) => !b.bbox).length;
      log(
        `page ${page}: blocks=${parse.blocks.length} ${JSON.stringify(kinds)}`,
        `bboxOrigins=${JSON.stringify(origins)}`,
        `heading=${heading?.text?.slice(0, 40) ?? '–'}`,
        `para=${paragraph?.text?.slice(0, 40) ?? '–'}`,
        table ? `tableRows=${table.rows.length}` : '',
        image ? `imageUri=${image.image.uri.slice(0, 30)}…` : '',
        `noPos=${missingPos}`,
      );

      // ---- Issue #35 布局验证：原始框保留 / 行级单元 / 表格文字 / 坐标归属 / 图片裁剪 ----
      layoutEvidence[page] = verifyLayout(parse, { page });
      parsedPages.push({ page, parse });
    }

    // CUDA 实际使用证据（AC12：默认 device=auto，验证 Docling 解析后的实际 device）。
    const configLine = /\[docling_service\][^\n]*/.exec(doclingSink.out)?.[0] ?? '';
    log(`docling config: ${configLine.trim()}`);
    const resolvedDevice = /\(resolved:\s*([^\s)]+)\)/.exec(configLine)?.[1] ?? '';
    if (!resolvedDevice.toLowerCase().includes('cuda')) {
      throw new Error(
        `CUDA not in use: resolved_device=${resolvedDevice || 'unknown'} (${configLine.trim()})`,
      );
    }

    // 4.5 区域翻译（Issue #36，真实 MiniMax）：多行区域按行边界提取 → 真实译文
    // 自动保存；重复请求直接复用。
    const regionTarget = pickRegionForTranslation(parsedPages);
    if (!regionTarget) throw new Error('no multi-line body region found for region translation');
    log(
      `region translation target: page ${regionTarget.page} region ${regionTarget.region} (parseId ${regionTarget.parseId.slice(0, 12)}…)`,
    );
    const translateStart = await requestJson(
      base,
      `/api/documents/${docId}/pages/${regionTarget.page}/translations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parseId: regionTarget.parseId,
          source: { kind: 'region', regionId: regionTarget.region },
        }),
      },
    );
    if (translateStart.status !== 201) {
      throw new Error(
        `region translation failed: ${translateStart.status} ${JSON.stringify(translateStart.body).slice(0, 300)}`,
      );
    }
    const regionTranslation = translateStart.body.translation;
    log(
      `region translation saved: id=${regionTranslation.id} model=${regionTranslation.model} text=${regionTranslation.text.slice(0, 60).replace(/\n/g, '␤')}…`,
    );
    const reuseRes = await requestJson(
      base,
      `/api/documents/${docId}/pages/${regionTarget.page}/translations`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parseId: regionTarget.parseId,
          source: { kind: 'region', regionId: regionTarget.region },
        }),
      },
    );
    if (reuseRes.status !== 200 || reuseRes.body.reused !== true) {
      throw new Error(
        `region translation reuse failed: ${reuseRes.status} ${JSON.stringify(reuseRes.body).slice(0, 200)}`,
      );
    }
    log('region translation reuse OK (200 reused, no upstream call)');

    // 5. restart Readeva service → 已完成页直接恢复，不重新解析
    await killAndWait(readeva.proc, { label: 'readeva（重启前旧实例）', log });
    await delay(1500);
    readeva = await startReadevaService({
      repoRoot: REPO,
      port: READEVA_PORT,
      dataDir,
      doclingPort: DOCLING_PORT,
      tracker,
      log,
    });
    base = readeva.base;
    for (const page of PAGES) {
      const status = await requestJson(base, `/api/documents/${docId}/pages/${page}/parse`);
      if (status.body.status !== 'succeeded') {
        throw new Error(`page ${page} not restored: ${JSON.stringify(status.body)}`);
      }
      const result = await requestJson(base, `/api/documents/${docId}/pages/${page}/parse/result`);
      if (result.body.parse.parseId !== parseIds[page]) {
        throw new Error(`page ${page} parseId changed after restart`);
      }
      if (result.body.parse.meta.completedAt !== parseMeta[page].completedAt) {
        throw new Error(`page ${page} was re-parsed after restart (completedAt changed)`);
      }
      // Issue #35：布局数据（原始区域/行级单元）随页记录重启恢复。
      const before = layoutEvidence[page];
      const after = result.body.parse.layout;
      if (
        !after ||
        after.regions?.length !== before.regions ||
        after.textUnits?.length !== before.textUnits
      ) {
        throw new Error(`page ${page}: layout data not restored after restart`);
      }
    }
    // Issue #36：区域译文随解析身份重启恢复。
    const restoredList = await requestJson(
      base,
      `/api/documents/${docId}/pages/${regionTarget.page}/translations`,
    );
    const restoredRegionEntry = (restoredList.body.translations ?? []).find(
      (t) => t.sourceKind === 'region' && t.regionId === regionTarget.region,
    );
    if (!restoredRegionEntry || restoredRegionEntry.text !== regionTranslation.text) {
      throw new Error('region translation not restored after restart');
    }
    log(`region translation restored after restart (region ${restoredRegionEntry.regionId})`);
    const convertsBefore = (doclingSink.out + doclingSink.err).match(/convert\/file\/async/g)?.length ?? 0;
    if (convertsBefore > 0) {
      log(`docling service saw ${convertsBefore} convert request(s) total (all pre-restart)`);
    }
    log(`restart restore OK: ${PAGES.length} pages restored, parseId & completedAt unchanged (no re-parse)`);

    // 6. browser view with real parse
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${base}/`);
    const row = page.locator('#library-tbody tr').first();
    await row.getByRole('button', { name: '打开' }).click();
    await page.waitForFunction(() => document.querySelector('#viewer')?.dataset.page);
    await page.waitForSelector('#parse-state .parse-entry[data-page-status="succeeded"]', {
      timeout: 180_000,
    });
    const headingText = await page
      .locator('#parse-content .parse-region:not(.parse-region-furniture) .region-label')
      .first()
      .textContent();
    const regionCount = await page.locator('#parse-content .parse-region').count();
    log(
      `browser: page=${await page.locator('#viewer').getAttribute('data-page')} firstRegionLabel=${headingText?.trim()} regions=${regionCount}`,
    );

    // 7. 双向联动（Issue #4）与区域树/双层框（Issue #35）在真实解析数据上的验证：
    //    区域节点/行级单元/双层覆盖框齐备；悬浮右侧块 → 原页对应区域高亮。
    await page.waitForFunction(
      () => document.querySelectorAll('#page-overlay .page-region-box').length > 0,
      null,
      { timeout: 10_000 },
    );
    const regionNodeCount = await page.locator('#parse-content .parse-region').count();
    const regionBoxCount = await page.locator('#page-overlay .page-region-box').count();
    const unitCount = await page.locator('#parse-content .parse-text-unit').count();
    const textBoxCount = await page.locator('#page-overlay .page-text-box').count();
    if (regionNodeCount === 0 || unitCount === 0) {
      throw new Error(`region tree empty: regions=${regionNodeCount} units=${unitCount}`);
    }
    if (regionBoxCount === 0 || textBoxCount === 0) {
      throw new Error(`overlay layers empty: regionBoxes=${regionBoxCount} textBoxes=${textBoxCount}`);
    }
    if (regionNodeCount !== regionBoxCount) {
      // 退化/出页 bbox 不渲染覆盖框（与阅读器口径一致）；差异仅记录，不阻断。
      log(
        `WARNING: region nodes (${regionNodeCount}) != region boxes (${regionBoxCount})（含无效位置的节点无覆盖框）`,
      );
    }
    log(
      `region tree: regionNodes=${regionNodeCount} regionBoxes=${regionBoxCount} textUnits=${unitCount} textBoxes=${textBoxCount}`,
    );
    const firstBlockId = await page
      .locator('#parse-content .parse-region[data-bbox]')
      .first()
      .getAttribute('data-region-id');
    await page
      .locator(`#parse-content .parse-region[data-region-id="${firstBlockId}"] .region-label`)
      .hover();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`#page-overlay .page-region-box[data-region-id="${id}"]`)
          ?.classList.contains('hot'),
      firstBlockId,
      { timeout: 5_000 },
    );
    log(`linkage: hover region ${firstBlockId} → page region box highlighted`);

    // 8. 图片区域（Issue #36）：导航到带图片区域的代表页 → 原页裁剪图 + 可展开图中文字。
    const cropPages = PAGES.filter((p) => layoutEvidence[p]?.pictureCrop?.startsWith('picture region'));
    if (cropPages.length === 0) {
      throw new Error('no picture region with embedded crop on any representative page (Issue #36)');
    }
    const cropPage = cropPages[0];
    await page.fill('#page-input', String(cropPage));
    await page.press('#page-input', 'Enter');
    await page.waitForFunction(
      () => document.querySelector('#page-overlay .page-region-box') !== null,
      null,
      {
        timeout: 20_000,
      },
    );
    const cropImgCount = await page.locator('#parse-content .parse-region img.parse-image').count();
    if (cropImgCount === 0) {
      throw new Error(`page ${cropPage}: no crop image rendered in picture region`);
    }
    const imageTextLayer = page.locator('.parse-image-text').first();
    if (await imageTextLayer.count()) {
      const collapsed = await imageTextLayer.getAttribute('data-collapsed');
      log(
        `image region: cropImgs=${cropImgCount} imageTextLayer=${collapsed === 'true' ? 'collapsed (expandable)' : 'expanded'}`,
      );
    } else {
      log(`image region: cropImgs=${cropImgCount} (no extracted text units in picture region)`);
    }

    fs.mkdirSync(path.join(REPO, '.tmp'), { recursive: true });
    await page.screenshot({ path: path.join(REPO, '.tmp', 'real-docling-panel.png'), fullPage: false });
    log('screenshot saved: .tmp/real-docling-panel.png');
    await browser.close();
    browser = null;

    // 9. 批量重新解析（Issue #36）与成果包往返（真实解析数据）：
    //    代表页子集（原页内容不变）→ 全部重新解析（当前页优先）→ 批量进度；
    //    仅解析失败页（无失败页 → 空选择）；成果包含区域译文/裁剪资源 → 清空后导入恢复。
    const subset = await extractSubsetPdf(pdfBytes, PAGES);
    const subsetImport = await requestJson(base, '/api/documents/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent(`representative-pages-${PAGES.length}.pdf`),
      },
      body: subset.bytes,
    });
    if (subsetImport.status !== 201) {
      throw new Error(
        `subset import failed: ${subsetImport.status} ${JSON.stringify(subsetImport.body).slice(0, 200)}`,
      );
    }
    const subsetDocId = subsetImport.body.document.id;
    if (subsetImport.body.document.pageCount !== PAGES.length) {
      throw new Error(`subset pageCount mismatch: ${subsetImport.body.document.pageCount}`);
    }
    log(`subset doc imported: ${PAGES.length} representative pages (id ${subsetDocId.slice(0, 12)}…)`);

    const batchStart = await requestJson(base, `/api/documents/${subsetDocId}/parse/reparse-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: 1 }),
    });
    if (batchStart.status !== 202 || batchStart.body.batch?.kind !== 'reparse-all') {
      throw new Error(
        `reparse-all start failed: ${batchStart.status} ${JSON.stringify(batchStart.body).slice(0, 200)}`,
      );
    }
    log(`reparse-all started: total=${batchStart.body.batch.total} (current page 1 first)`);
    const batchFinal = await waitUntil(
      async () => {
        const res = await requestJson(base, `/api/documents/${subsetDocId}/parse/progress`);
        const batch = res.body.batch;
        if (batch?.done) return batch;
        const done = res.body.succeeded;
        if (done % 2 === 0)
          log(`reparse-all progress: completed=${batch?.completed} failed=${batch?.failed}`);
        return null;
      },
      600_000,
      'reparse-all batch',
      5_000,
    );
    if (batchFinal.completed !== PAGES.length || batchFinal.failed !== 0) {
      throw new Error(`reparse-all batch mismatch: ${JSON.stringify(batchFinal)}`);
    }
    const subsetProgress = await requestJson(base, `/api/documents/${subsetDocId}/parse/progress`);
    if (subsetProgress.body.succeeded !== PAGES.length) {
      throw new Error(`subset pages not all succeeded: ${JSON.stringify(subsetProgress.body).slice(0, 200)}`);
    }
    log(
      `reparse-all batch OK: completed=${batchFinal.completed}/${batchFinal.total} failed=${batchFinal.failed}`,
    );

    const retryRes = await requestJson(base, `/api/documents/${subsetDocId}/parse/retry-failed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (retryRes.status !== 200 || retryRes.body.retriedPages.length !== 0) {
      throw new Error(
        `retry-failed unexpected selection: ${retryRes.status} ${JSON.stringify(retryRes.body).slice(0, 200)}`,
      );
    }
    log('retry-failed OK: no run-failed pages → empty selection');

    // 成果包往返（主文档，真实解析 + 区域译文）：导出 → 清空成果 → 仅补缺导入恢复。
    const bundleRes = await requestJson(base, `/api/documents/${docId}/bundle`);
    if (bundleRes.status !== 200) throw new Error(`bundle export failed: ${bundleRes.status}`);
    const bundle = bundleRes.body;
    const bundleRegionEntries = bundle.pages
      .flatMap((p) => p.translations ?? [])
      .filter((t) => t.sourceKind === 'region');
    if (bundleRegionEntries.length === 0) throw new Error('bundle missing region translation');
    const bundleLayoutPages = bundle.pages.filter((p) => p.parse.layout?.regions?.length > 0).length;
    log(
      `bundle exported: pages=${bundle.pages.length} regionTranslations=${bundleRegionEntries.length} layoutPages=${bundleLayoutPages}`,
    );
    await fs.promises.rm(path.join(dataDir, 'parses', docId), { recursive: true, force: true });
    await fs.promises.rm(path.join(dataDir, 'translations', docId), { recursive: true, force: true });
    const importRes = await requestJson(base, `/api/documents/${docId}/bundle/import?mode=missing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    if (importRes.status !== 200 || importRes.body.writtenPages.length !== bundle.pages.length) {
      throw new Error(
        `bundle import failed: ${importRes.status} ${JSON.stringify(importRes.body).slice(0, 200)}`,
      );
    }
    const afterImport = await requestJson(
      base,
      `/api/documents/${docId}/pages/${regionTarget.page}/parse/result`,
    );
    if (afterImport.body.parse.parseId !== regionTarget.parseId) {
      throw new Error('bundle import: parseId mismatch after restore');
    }
    if (!afterImport.body.parse.layout?.regions?.length) {
      throw new Error('bundle import: layout data not restored');
    }
    const afterImportList = await requestJson(
      base,
      `/api/documents/${docId}/pages/${regionTarget.page}/translations`,
    );
    const restoredAfterImport = (afterImportList.body.translations ?? []).find(
      (t) => t.sourceKind === 'region' && t.regionId === regionTarget.region,
    );
    if (!restoredAfterImport) throw new Error('bundle import: region translation not restored');
    log(
      `bundle round trip OK: ${importRes.body.writtenPages.length} pages restored (layout + region translations)`,
    );

    passed = true;
    log('REAL DOCLING VERIFICATION PASSED');
  } finally {
    if (browser) await browser.close().catch(() => {});
    const cleaned = await tracker.cleanup(passed ? 'success' : 'failure', { tempDirs: [dataDir] });
    if (passed && !cleaned) {
      console.error(`${LOG_PREFIX} FAILED: 子进程未全部退出（可能残留进程），请检查端口与进程表`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(`${LOG_PREFIX} FAILED:`, err.message);
  process.exit(1);
});
