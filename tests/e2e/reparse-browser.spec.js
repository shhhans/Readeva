import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-key-123';

/**
 * Issue #9 浏览器级用例（mock Docling 固定解析 + mock MiniMax 固定翻译）：
 * - 重新解析成功：新内容替换展示、旧译文卡片消失（新 parseId 空态）、重新翻译
 *   保存后展示与落盘一致（translations/<docId>/<新 parseId>.json）；
 * - 重新解析进行中：状态条目展示「正在重新解析…」；
 * - 重新解析失败：失败原因可见、旧内容与旧译文保留（重试按钮就地重新发起）；
 *   重试成功后替换并清空旧译文。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let parseId1;
let parseId2;

async function openReader(page, id) {
  // 先回书库再进入阅读视图：同 URL 的纯 hash 导航不会重载页面，
  // 无法模拟「重新打开文档」；经书库触发完整 teardown/重建。
  await page.goto(`${service.base}/#/`);
  await page.goto(`${service.base}/#/read/${id}`);
  await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({
    timeout: 15000,
  });
}

async function parsePageAndWait(doc, page) {
  await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse/result`);
  return (await res.json()).parse;
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({});
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  docId = (await res.json()).document.id;

  // 预解析全部 8 页：浏览器用例期间无背景转换，setBehavior/setFailPages 只作用于
  // 用例自己触发的重新解析（行为脚本不会被整本补全消耗）。
  for (let page = 1; page <= 8; page += 1) {
    const parse = await parsePageAndWait(docId, page);
    if (page === 1) parseId1 = parse.parseId;
    if (page === 2) parseId2 = parse.parseId;
  }

  // 预建绑定译文：第 1 页与第 2 页各一条块译文（浏览器内以「已有译文」恢复）。
  for (const [page, parseId] of [
    [1, parseId1],
    [2, parseId2],
  ]) {
    const t = await fetch(`${service.base}/api/documents/${docId}/pages/${page}/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, source: { kind: 'block', blockId: 'b1' } }),
    });
    expect(t.status).toBe(201);
  }
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

test('重新解析成功：状态可见 → 新内容替换 → 旧译文卡片消失（空态）', async ({ page }) => {
  await openReader(page, docId);
  // 旧内容与「已有译文」卡片就位。
  await expect(page.locator('.parse-entry-text')).toContainText('第 1 页解析完成');
  const oldCard = page.locator(
    '.block-translation[data-block-id="b1"][data-translation-state="done"]',
  );
  await expect(oldCard).toBeVisible();
  await expect(oldCard).toHaveAttribute('data-reused', 'true');
  const oldHeading = page.locator('text=Sample A · Inflight Service Manual (fixture)');
  await expect(oldHeading.first()).toBeVisible();

  // 放慢转换以观察「正在重新解析…」状态；用不同文档重解析（新 parseId），然后点击重新解析。
  docling.setConvertDelay(400);
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const convertsBefore = docling.convertCalls();
  await page.locator('.parse-entry-reparse').click();
  const running = page.locator('.parse-entry[data-page-status="running"]');
  await expect(running).toBeVisible();
  await expect(running.locator('.parse-entry-text')).toContainText('正在重新解析');

  // 完成：状态回到已完成，内容替换为 page-3 固定结果（新标题/表格出现，旧标题消失）。
  await expect(page.locator('.parse-entry[data-page-status="succeeded"]')).toBeVisible();
  await expect(page.locator('.parse-entry-text')).toContainText('第 1 页解析完成');
  const newHeading = page.locator('.parse-block[data-block-id="b1"]');
  await expect(newHeading).toContainText('Cabin equipment checks');
  await expect(page.locator('.parse-table')).toBeVisible();
  await expect(page.locator('text=Sample A · Inflight Service Manual (fixture)')).toHaveCount(0);
  expect(docling.convertCalls()).toBe(convertsBefore + 1);
  docling.setConvertDelay(0);
  docling.setBehavior(null);

  // 译文视图 = 新 parseId 空态：旧译文卡片消失，服务端 GET 同步为空。
  await expect(page.locator('.block-translation')).toHaveCount(0);
  const statusRes = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
  const newParseId = (await statusRes.json()).parseId;
  expect(newParseId).toBeTruthy();
  expect(newParseId).not.toBe(parseId1);
  const list = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
  ).json();
  expect(list.parseId).toBe(newParseId);
  expect(list.translations).toEqual([]);
  // 旧 parseId 绑定的译文文件已真删。
  expect(
    fs.existsSync(path.join(service.dataDir, 'translations', docId, `${parseId1}.json`)),
  ).toBe(false);
});

test('重新解析后重新翻译：新译文保存落盘，展示与保存结果一致', async ({ page }) => {
  // 重新打开文档（新浏览器会话）：第 1 页为新解析（page-3 内容），译文空态。
  await openReader(page, docId);
  await expect(page.locator('.parse-entry-text')).toContainText('第 1 页解析完成');
  await expect(page.locator('.parse-block[data-block-id="b1"]')).toContainText(
    'Cabin equipment checks',
  );
  await expect(page.locator('.block-translation')).toHaveCount(0);
  const statusRes = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
  const newParseId = (await statusRes.json()).parseId;

  minimax.setDelay(400);
  const callsBefore = minimax.chatCalls();
  await page.locator('.parse-block[data-block-id="b1"] .block-translate-button').click();
  const pending = page.locator(
    '.block-translation[data-block-id="b1"][data-translation-state="loading"]',
  );
  await expect(pending).toBeVisible();
  await expect(pending.locator('.translation-loading')).toContainText('翻译中');

  const done = page.locator(
    '.block-translation[data-block-id="b1"][data-translation-state="done"]',
  );
  await expect(done).toBeVisible();
  await expect(done.locator('.translation-text')).toHaveText('【译】Cabin equipment checks');
  await expect(done.locator('.translation-source-tag')).toHaveText('内容块');
  await expect(done).toHaveAttribute('data-reused', 'false');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  minimax.setDelay(0);

  // 展示与落盘一致：译文文件以新 parseId 命名，条目文本与卡片一致。
  const file = path.join(service.dataDir, 'translations', docId, `${newParseId}.json`);
  expect(fs.existsSync(file)).toBe(true);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(record.parseId).toBe(newParseId);
  const entries = Object.values(record.translations);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    sourceKind: 'block',
    blockId: 'b1',
    targetLanguage: 'zh',
    text: '【译】Cabin equipment checks',
  });
  const list = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
  ).json();
  expect(list.translations.map((t) => t.text)).toEqual(['【译】Cabin equipment checks']);
});

test('重新解析失败：原因可见，旧内容与旧译文保留；重试成功后替换', async ({ page }) => {
  // 打开文档（恢复到上次阅读页 1）后翻到第 2 页（预解析默认内容 + 预建块译文）。
  await openReader(page, docId);
  await page.locator('#page-next').click();
  await expect(page.locator('.parse-entry-text')).toContainText('第 2 页解析完成');
  const card = page.locator(
    '.block-translation[data-block-id="b1"][data-translation-state="done"]',
  );
  await expect(card).toBeVisible();

  // 注入第 2 页转换失败 → 重新解析失败。
  docling.setFailPages({ 2: 'mock browser re-parse failure' });
  await page.locator('.parse-entry-reparse').click();
  const failed = page.locator('.parse-entry[data-page-status="failed"]');
  await expect(failed).toBeVisible();
  await expect(failed).toHaveAttribute('data-reparse-failed', 'true');
  await expect(failed.locator('.parse-entry-text')).toContainText('重新解析失败');
  await expect(failed.locator('.parse-entry-text')).toContainText('已保留原解析与译文');
  await expect(failed.locator('.parse-entry-text')).toContainText('mock browser re-parse failure');
  await expect(failed.locator('.parse-entry-retry')).toHaveText('重试重新解析');

  // 失败保留：旧内容（默认文档段落与标题）与旧译文卡片仍在；落盘记录与译文文件不变。
  await expect(page.locator('.parse-block[data-block-id="b0"]')).toContainText(
    'Sample A · Inflight Service Manual (fixture)',
  );
  await expect(page.locator('.parse-block[data-block-id="b1"]')).toContainText(
    'The reading position of this document',
  );
  await expect(card).toBeVisible();
  const statusBefore = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/parse`)
  ).json();
  expect(statusBefore.parseId).toBe(parseId2);
  const list = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/translations`)
  ).json();
  expect(list.parseId).toBe(parseId2);
  expect(list.translations).toHaveLength(1);
  const recordPath = path.join(service.dataDir, 'parses', docId, 'page-2.json');
  expect(JSON.parse(fs.readFileSync(recordPath, 'utf8'))).toMatchObject({
    status: 'succeeded',
    parseId: parseId2,
  });
  expect(
    fs.existsSync(path.join(service.dataDir, 'translations', docId, `${parseId2}.json`)),
  ).toBe(true);

  // 解除注入 → 就地重试重新解析：成功替换为新内容，旧译文清空。
  docling.setFailPages({});
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  await failed.locator('.parse-entry-retry').click();
  await expect(page.locator('.parse-entry[data-page-status="succeeded"]')).toBeVisible();
  await expect(page.locator('.parse-block[data-block-id="b1"]')).toContainText(
    'Cabin equipment checks',
  );
  await expect(page.locator('.block-translation')).toHaveCount(0);
  const statusAfter = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/parse`)
  ).json();
  expect(statusAfter.parseId).toBeTruthy();
  expect(statusAfter.parseId).not.toBe(parseId2);
  const listAfter = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/translations`)
  ).json();
  expect(listAfter.parseId).toBe(statusAfter.parseId);
  expect(listAfter.translations).toEqual([]);
  expect(
    fs.existsSync(path.join(service.dataDir, 'translations', docId, `${parseId2}.json`)),
  ).toBe(false);
  docling.setBehavior(null);
});
