/**
 * 真实 MiniMax 接入验证（Issue #8 验收第 6 条的真实接入层）。
 *
 * 流程：
 *  1. 前置检查：MINIMAX_API_KEY（中国站密钥）、READEVA_VERIFY_PYTHON、READEVA_VERIFY_PDF 已设置
 *  2. 启动真实 Docling 服务
 *  3. 启动 Readeva 服务（不设 READEVA_MINIMAX_BASE_URL → 默认中国站
 *     https://api.minimax.cn/v1，模型固定 MiniMax-M3.1-Flash，密钥取环境变量）
 *  4. 导入指定 PDF，解析代表页（默认第 15 页）
 *  5. 真实翻译：内容块（段落）+ 选文各一次 → 复用请求验证（reused，零新增调用）
 *  6. 重启 Readeva 服务：译文从服务端恢复（parseId 不变、复用语义不变）
 *  7. 浏览器打开阅读视图：点击内容块「翻译」按钮走真实链路，截图留档
 *
 * 环境变量：
 *  - MINIMAX_API_KEY（必需，中国站密钥；脚本不打印、不落盘密钥）
 *  - READEVA_VERIFY_PYTHON（必需，docling 环境 python 可执行文件路径）
 *  - READEVA_VERIFY_PDF（必需，待验收 PDF 文件路径）
 *  - READEVA_VERIFY_PAGE（可选，默认 15）
 *
 * 运行（仓库根目录）：node scripts/verify-real-minimax.mjs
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
const LOG_PREFIX = '[verify-minimax]';
const log = (...args) => console.log(LOG_PREFIX, ...args);

const DOCLING_PORT = 5001;
const READEVA_PORT = 8899;
const API_KEY_ENV = 'MINIMAX_API_KEY';

const verifyPageRaw = process.env.READEVA_VERIFY_PAGE;
const VERIFY_PAGE = verifyPageRaw === undefined ? 15 : Number(verifyPageRaw);
if (!Number.isInteger(VERIFY_PAGE) || VERIFY_PAGE < 1) {
  console.error(`${LOG_PREFIX} 无效的 READEVA_VERIFY_PAGE: ${verifyPageRaw}（须为正整数）`);
  process.exit(1);
}

const tracker = createProcessTracker({ log });

/** 脱敏：任何输出都不携带密钥（防手滑；密钥只在出站请求头里使用）。 */
function assertNoKeyLeak(...values) {
  const key = process.env[API_KEY_ENV] ?? '';
  if (!key) return;
  for (const value of values) {
    if (typeof value === 'string' && value.includes(key)) {
      throw new Error('internal error: api key leaked into output');
    }
  }
}

async function main() {
  if (!process.env[API_KEY_ENV]) {
    console.error(
      `${LOG_PREFIX} 未设置环境变量 ${API_KEY_ENV}（MiniMax 中国站密钥）。` +
        ' PowerShell: $env:MINIMAX_API_KEY="<key>"; CMD: set MINIMAX_API_KEY=<key> 后重试。',
    );
    process.exit(1);
  }
  const python = requireEnvFile(
    'READEVA_VERIFY_PYTHON',
    'docling 环境 python 可执行文件路径（例如 conda env readeva 的 python）',
    LOG_PREFIX,
  );
  const pdf = requireEnvFile('READEVA_VERIFY_PDF', '待验收 PDF 文件路径', LOG_PREFIX);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-real-minimax-'));
  log('data dir:', dataDir);
  let ok = false;
  let browser = null;

  try {
    // 1. 真实 Docling 服务
    await startDoclingService({
      python,
      repoRoot: REPO,
      port: DOCLING_PORT,
      tracker,
      timeoutMs: 120_000,
      intervalMs: 500,
    });
    log('docling service ready on port', DOCLING_PORT);

    // 2. Readeva 服务（默认中国站 MiniMax 地址 + 环境变量密钥）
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

    const config = await requestJson(base, '/api/translate/service');
    log('translate service:', JSON.stringify(config.body));
    if (!config.body.configured) throw new Error(`${API_KEY_ENV} 未被服务读到`);
    if (config.body.model !== 'MiniMax-M3.1-Flash') throw new Error(`模型不符: ${config.body.model}`);
    assertNoKeyLeak(JSON.stringify(config.body));

    // 3. 导入指定 PDF 并解析代表页
    const pdfBytes = fs.readFileSync(pdf);
    const imported = await requestJson(base, '/api/documents/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent(path.basename(pdf)),
      },
      body: pdfBytes,
    });
    if (imported.status !== 201) throw new Error(`import failed: ${imported.status}`);
    const docId = imported.body.document.id;
    log('imported:', imported.body.document.name, 'pages:', imported.body.document.pageCount);

    const parseStart = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/parse`, {
      method: 'POST',
    });
    if (parseStart.status !== 202 && parseStart.status !== 200) {
      throw new Error(`parse start: ${parseStart.status} ${JSON.stringify(parseStart.body)}`);
    }
    const finalStatus = await waitUntil(
      async () => {
        const s = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/parse`);
        if (s.body.status === 'succeeded' || s.body.status === 'failed') return s.body;
        return null;
      },
      180_000,
      `page ${VERIFY_PAGE} parse`,
      500,
    );
    if (finalStatus.status !== 'succeeded') {
      throw new Error(`page ${VERIFY_PAGE} parse failed: ${finalStatus.error}`);
    }
    const parse = (await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/parse/result`)).body
      .parse;
    const parseId = parse.parseId;
    const kinds = {};
    for (const block of parse.blocks) kinds[block.kind] = (kinds[block.kind] ?? 0) + 1;
    log(
      `page ${VERIFY_PAGE}: parseId=${parseId.slice(0, 10)}… blocks=${parse.blocks.length} ${JSON.stringify(kinds)}`,
    );

    // 4. 真实翻译：内容块（段落）+ 选文
    const paragraph = parse.blocks.find((b) => b.kind === 'paragraph' && (b.text ?? '').trim().length > 40);
    if (!paragraph) throw new Error('no paragraph block to translate');
    const blockPost = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, source: { kind: 'block', blockId: paragraph.id } }),
    });
    if (blockPost.status !== 201) {
      throw new Error(
        `block translation failed: ${blockPost.status} ${JSON.stringify(blockPost.body).slice(0, 300)}`,
      );
    }
    const blockTranslation = blockPost.body.translation;
    assertNoKeyLeak(JSON.stringify(blockPost.body));
    log(`块译文 [${blockTranslation.id}] model=${blockTranslation.model}:`);
    log('  原文:', paragraph.text.slice(0, 120).replace(/\s+/g, ' '));
    log('  译文:', blockTranslation.text.slice(0, 160).replace(/\s+/g, ' '));

    const selectionText = paragraph.text.slice(0, 240);
    const selPost = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, source: { kind: 'selection', text: selectionText } }),
    });
    if (selPost.status !== 201) {
      throw new Error(
        `selection translation failed: ${selPost.status} ${JSON.stringify(selPost.body).slice(0, 300)}`,
      );
    }
    const selTranslation = selPost.body.translation;
    assertNoKeyLeak(JSON.stringify(selPost.body));
    log(`选文译文 [${selTranslation.sourceKind}]:`, selTranslation.text.slice(0, 160).replace(/\s+/g, ' '));

    // 5. 复用：重复请求直接复用（不再调用真实服务）
    const reuse = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, source: { kind: 'block', blockId: paragraph.id } }),
    });
    if (reuse.status !== 200 || reuse.body.reused !== true) {
      throw new Error(`reuse failed: ${reuse.status} ${JSON.stringify(reuse.body).slice(0, 200)}`);
    }
    log('复用验证 OK：重复请求 reused=true（零新增上游调用）');

    // 6. 重启服务 → 译文从服务端恢复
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
    const restored = await requestJson(base, `/api/documents/${docId}/pages/${VERIFY_PAGE}/translations`);
    if (restored.body.parseId !== parseId) throw new Error('parseId changed after restart');
    const restoredIds = restored.body.translations.map((t) => t.id);
    if (!restoredIds.includes(blockTranslation.id) || !restoredIds.includes(selTranslation.id)) {
      throw new Error(`translations not restored: ${JSON.stringify(restoredIds)}`);
    }
    log(`重启恢复 OK：${restored.body.translations.length} 条译文从服务端取回（parseId 不变）`);

    // 7. 浏览器真实链路：点击内容块「翻译」按钮
    await requestJson(base, `/api/documents/${docId}/progress`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ page: VERIFY_PAGE, zoom: 1 }),
    });
    log('reading position set to page', VERIFY_PAGE);
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('console', (m) => log('[console]', m.type(), m.text().slice(0, 150)));
    page.on('pageerror', (e) => log('[pageerror]', e.message.slice(0, 200)));
    await page.goto(`${base}/#/read/${docId}`);
    await waitUntil(
      async () => {
        const state = await page.evaluate(() => ({
          readerHidden: document.querySelector('#view-reader')?.hidden,
          readerError: document.querySelector('#reader-error')?.textContent,
          viewerPage: document.querySelector('#viewer')?.dataset.page ?? null,
          parseState: document.querySelector('#parse-state')?.textContent?.slice(0, 80),
          blocks: document.querySelectorAll('#parse-content .parse-block').length,
        }));
        log('page state:', JSON.stringify(state));
        return state.blocks > 0;
      },
      120_000,
      'parse blocks visible',
      500,
    );
    await page.waitForSelector('.block-translation[data-translation-state="done"]', { timeout: 30_000 });
    const restoredCount = await page.locator('.block-translation[data-translation-state="done"]').count();
    const reusedChips = await page.locator('.translation-reused').count();
    log(`浏览器：恢复译文 ${restoredCount} 条（复用标注 ${reusedChips} 处）`);

    const blocks = page.locator('#parse-content .parse-block[data-block-id]');
    const total = await blocks.count();
    let translatedViaUi = null;
    for (let i = 0; i < total; i += 1) {
      const block = blocks.nth(i);
      const blockId = await block.getAttribute('data-block-id');
      const hasButton = await block.locator('.block-translate-button').count();
      const existing = await page.locator(`.block-translation[data-block-id="${blockId}"]`).count();
      if (hasButton > 0 && existing === 0) {
        await block.locator('.block-translate-button').click();
        translatedViaUi = await page
          .locator(
            `.block-translation[data-block-id="${blockId}"][data-translation-state="done"] .translation-text`,
          )
          .textContent({ timeout: 120_000 });
        log(`浏览器真实翻译 block=${blockId}:`, String(translatedViaUi).slice(0, 120).replace(/\s+/g, ' '));
        break;
      }
    }
    if (!translatedViaUi) log('浏览器：本页所有可翻译块均已有译文（跳过 UI 新翻译）');
    fs.mkdirSync(path.join(REPO, '.tmp'), { recursive: true });
    await page.screenshot({ path: path.join(REPO, '.tmp', 'real-minimax-panel.png'), fullPage: false });
    log('截图已保存: .tmp/real-minimax-panel.png');
    await browser.close();
    browser = null;

    ok = true;
    log('✅ 真实 MiniMax 接入验证全部通过（中国站 api.minimax.cn · MiniMax-M3.1-Flash）');
  } finally {
    if (browser) await browser.close().catch(() => {});
    const cleaned = await tracker.cleanup(ok ? 'success' : 'failure', { tempDirs: [dataDir] });
    if (ok && !cleaned) {
      console.error(`${LOG_PREFIX} FAILED: 子进程未全部退出（可能残留进程），请检查端口与进程表`);
      process.exit(1);
    }
  }
}

main().catch((err) => {
  console.error(`${LOG_PREFIX} FAILED:`, err.message);
  process.exit(1);
});
