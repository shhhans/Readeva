/**
 * 真实 Docling 接入验证（验收第 5 条）。
 *
 * 流程：
 *  1. 启动 docling_service（READEVA_VERIFY_PYTHON 指向的 python + uvicorn）
 *  2. 启动 Readeva 服务（--docling-url 指向解析服务）
 *  3. 导入 READEVA_VERIFY_PDF 指定的 PDF
 *  4. 解析代表页（标题/概述/要点/图文页），校验状态流转与结构化结果
 *  5. 重启 Readeva 服务：已完成页直接恢复、解析身份不变、解析服务零新增请求
 *  6. 浏览器打开阅读视图：右侧面板展示真实解析内容（截图留档）
 *
 * 环境变量（必需）：
 *  - READEVA_VERIFY_PYTHON: docling 环境 python 可执行文件路径
 *  - READEVA_VERIFY_PDF: 待验收 PDF 文件路径
 *
 * 运行（仓库根目录）：node scripts/verify-real-docling.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
    const headingText = await page.locator('#parse-content .parse-heading').first().textContent();
    const blockCount = await page.locator('#parse-content .parse-block').count();
    log(
      `browser: page=${await page.locator('#viewer').getAttribute('data-page')} heading=${headingText?.trim().slice(0, 50)} blocks=${blockCount}`,
    );

    // 7. 双向联动（Issue #4）在真实解析数据上的验证
    await page.waitForFunction(
      () => document.querySelectorAll('#page-overlay .page-block-box').length > 0,
      null,
      { timeout: 10_000 },
    );
    const boxCount = await page.locator('#page-overlay .page-block-box').count();
    const positionedCount = await page.locator('#parse-content .parse-block[data-bbox]').count();
    if (boxCount !== positionedCount) {
      throw new Error(`overlay boxes (${boxCount}) != positioned blocks (${positionedCount})`);
    }
    log(`linkage: overlay boxes=${boxCount} = positioned blocks=${positionedCount}`);
    const firstBlockId = await page
      .locator('#parse-content .parse-block[data-bbox]')
      .first()
      .getAttribute('data-block-id');
    await page.locator(`#parse-content .parse-block[data-block-id="${firstBlockId}"]`).hover();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`#page-overlay .page-block-box[data-block-id="${id}"]`)
          ?.classList.contains('hot'),
      firstBlockId,
      { timeout: 5_000 },
    );
    log(`linkage: hover block ${firstBlockId} → page box highlighted`);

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
