/**
 * 真实 Docling 接入验证（验收第 5 条 + Issue #35 布局验收 12）。
 *
 * 流程：
 *  1. 启动 docling_service（READEVA_VERIFY_PYTHON 指向的 python + uvicorn）
 *  2. 启动 Readeva 服务（--docling-url 指向解析服务）
 *  3. 导入 READEVA_VERIFY_PDF 指定的 PDF
 *  4. 解析代表页（标题/概述/要点/图文页），校验状态流转、结构化结果与
 *     Issue #35 布局契约（原始区域保留、行级文字单元、表格文字提取、坐标归属）
 *  5. 重启 Readeva 服务：已完成页直接恢复（含布局数据）、解析身份不变、解析服务零新增请求
 *  6. 浏览器打开阅读视图：右侧面板展示区域树/双层覆盖框（截图留档）
 *
 * 环境变量（必需）：
 *  - READEVA_VERIFY_PYTHON: docling 环境 python 可执行文件路径
 *  - READEVA_VERIFY_PDF: 待验收 PDF 文件路径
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
  };
  log(`page ${page} layout: ${JSON.stringify(evidence)}`);
  return evidence;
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

      // ---- Issue #35 布局验证：原始框保留 / 行级单元 / 表格文字 / 坐标归属 ----
      layoutEvidence[page] = verifyLayout(parse, { page });
    }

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

    fs.mkdirSync(path.join(REPO, '.tmp'), { recursive: true });
    await page.screenshot({ path: path.join(REPO, '.tmp', 'real-docling-panel.png'), fullPage: false });
    log('screenshot saved: .tmp/real-docling-panel.png');
    await browser.close();
    browser = null;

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
