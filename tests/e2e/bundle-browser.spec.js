import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-key-123';

/**
 * Issue #10 浏览器级用例（真实浏览器 UI 操作）：成果包导出下载与往返恢复
 * （解析/译文/阅读位置）、冲突页数展示与三种冲突选择（取消零写入 / 仅补缺 /
 * 覆盖整体替换）、错误 PDF（内容身份不符）与无效成果包的明确失败提示。
 *
 * 确定性设计：阅读视图打开会自动解析当前页/调度未解析页（Issue #5/#3），
 * 因此「缺失页」状态用 mock 按页失败保持（失败 ≠ 成功，冲突盘点稳定）；
 * 往复恢复用第二份独立服务（全部页已预解析，打开后零调度）承载导入。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let docBId;
let bundlePage2ParseId;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-bundle-browser-'));

async function j(url, options = {}) {
  const res = await fetch(url, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* 无 JSON 响应体 */
  }
  return { status: res.status, body };
}

async function parsePageAndWait(base, doc, page) {
  await fetch(`${base}/api/documents/${doc}/pages/${page}/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const res = await fetch(`${base}/api/documents/${doc}/pages/${page}/parse`);
      return (await res.json()).status;
    })
    .toBe('succeeded');
  return (await (await fetch(`${base}/api/documents/${doc}/pages/${page}/parse/result`)).json()).parse;
}

async function openReader(page, id) {
  // 先回书库再进入阅读视图：同 URL 的纯 hash 导航不会重载页面，
  // 无法模拟「重新打开文档」；经书库触发完整 teardown/重建。
  await page.goto(`${service.base}/#/`);
  await page.goto(`${service.base}/#/read/${id}`);
  await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({
    timeout: 15000,
  });
}

async function importBundleFile(page, filePath) {
  await page.locator('#bundle-import-input').setInputFiles(filePath);
  await expect(page.locator('#bundle-dialog')).toBeVisible();
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({ byPage: { 3: PAGE3_DOC } });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });

  const impA = await j(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  docId = impA.body.document.id;
  // 预解析全部 8 页：阅读视图打开后无后台调度，冲突计数断言确定。
  for (let page = 1; page <= 8; page += 1) {
    const parsed = await parsePageAndWait(service.base, docId, page);
    if (page === 2) bundlePage2ParseId = parsed.parseId;
  }
  // 第 1、2 页各一条块译文（导入恢复断言的数据源；阅读视图打开在第 2 页）。
  for (const page of [1, 2]) {
    const parsed = await parsePageAndWait(service.base, docId, page);
    const block = parsed.blocks.find((b) => b.kind === 'paragraph');
    const tr = await j(`${service.base}/api/documents/${docId}/pages/${page}/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId: parsed.parseId, source: { kind: 'block', blockId: block.id } }),
    });
    expect(tr.status).toBe(201);
  }
  // 阅读位置第 2 页（导出快照携带，导入后恢复）。
  await j(`${service.base}/api/documents/${docId}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 2, zoom: 1.2 }),
  });

  const impB = await j(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-b.pdf' },
    body: fs.readFileSync(FIXTURE_B),
  });
  docBId = impB.body.document.id;
  await parsePageAndWait(service.base, docBId, 1);
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('成果往返：界面导出下载 → 独立书库界面导入覆盖 → 解析/译文/阅读位置恢复', async ({ page }) => {
  await openReader(page, docId);

  // 导出：真实 UI 点击 → 附件下载。
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#bundle-export').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.readeva\.json$/);
  const bundlePath = path.join(tmpDir, 'roundtrip.readeva.json');
  await download.saveAs(bundlePath);
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  expect(bundle.kind).toBe('readeva.bundle');
  expect(bundle.formatVersion).toBe(1);
  expect(bundle.document.sha256).toBe(docId);
  expect(bundle.pages).toHaveLength(8);
  expect(bundle.readingPosition).toEqual({ page: 2, zoom: 1.2 });
  await expect(page.locator('#bundle-status')).toContainText('成果包已导出：8 页解析');

  // 目标书库（独立服务 = 换机/丢数据后的本地书库）：同内容 PDF 已导入、
  // 全部页预解析（打开阅读视图零调度，冲突计数确定）。
  const mockB = await startMockDocling({ byPage: { 3: PAGE3_DOC } });
  const serviceB = await startService({
    env: {
      READEVA_DOCLING_URL: mockB.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });
  try {
    const imp = await j(`${serviceB.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'renamed-copy.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    expect(imp.body.document.id).toBe(docId); // 文档名不作为身份依据
    for (let page = 1; page <= 8; page += 1) {
      await parsePageAndWait(serviceB.base, docId, page);
    }
    const convertsBeforeImport = mockB.convertCalls();

    // 目标书库阅读视图：选择文件 → 冲突对话框（8 冲突 / 0 缺失）→ 覆盖已有页面。
    await page.goto(`${serviceB.base}/#/read/${docId}`);
    await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({
      timeout: 15000,
    });
    await importBundleFile(page, bundlePath);
    await expect(page.locator('#bundle-conflict-summary')).toContainText('内容身份匹配');
    await expect(page.locator('#bundle-conflict-summary')).toContainText('冲突（已有解析成果）页数：8');
    await expect(page.locator('#bundle-conflict-summary')).toContainText('缺失页数：0');
    await page.locator('#bundle-dialog button[value="overwrite"]').click();

    await expect(page.locator('#bundle-dialog')).toBeHidden();
    await expect(page.locator('#bundle-status')).toContainText('导入完成：写入 8 页');
    await expect(page.locator('#bundle-status')).toContainText('覆盖已有 8、补缺 0');
    await expect(page.locator('#bundle-status')).toContainText('译文 2 条');
    await expect(page.locator('#bundle-status')).toContainText('阅读位置已恢复（第 2 页）');

    // 面板就地恢复：当前页（第 1 页）解析内容与已保存译文（复用标注）重新可见。
    await expect(page.locator('#parse-content .parse-block').first()).toBeVisible();
    await expect(
      page.locator('.block-translation[data-source-kind="block"][data-translation-state="done"]'),
    ).toBeVisible();
    await expect(
      page.locator(
        '.block-translation[data-source-kind="block"][data-translation-state="done"] .translation-reused',
      ),
    ).toHaveText('已有译文');

    // 服务端已恢复导出时刻的阅读位置；阅读视图仍停在当前页（离开时保存自身位置）。
    const progress = await j(`${serviceB.base}/api/documents/${docId}/progress`);
    expect(progress.body.progress).toEqual(expect.objectContaining({ page: 2, zoom: 1.2 }));

    // 全新浏览器会话重开（模拟重开/换机）：恢复到导出时刻的阅读位置（第 2 页、120%）。
    const freshContext = await page.context().browser().newContext();
    const freshPage = await freshContext.newPage();
    await freshPage.goto(`${serviceB.base}/#/read/${docId}`);
    await expect(freshPage.locator('#page-input')).toHaveValue('2', { timeout: 15000 });
    await expect(freshPage.locator('#zoom-level')).toHaveText('120%');
    // 后台零重解析：导入的成果直接取回（解析服务零新增转换）。
    expect(mockB.convertCalls()).toBe(convertsBeforeImport);
    await freshContext.close();
  } finally {
    await stopService(serviceB);
    await mockB.close();
  }
});

test('三种冲突选择：冲突页数展示 → 取消零写入 → 仅补缺不触碰已有页 → 覆盖整体替换', async ({ page }) => {
  // 造冲突状态：导出快照 → 第 2 页本地记录删除且 mock 固定失败（保持缺失，
  // 不被阅读视图的自动调度重新解析成功）→ 第 1 页加本地独有译文。
  const bundlePath = path.join(tmpDir, 'conflicts.readeva.json');
  const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
  fs.writeFileSync(bundlePath, await bundleRes.text());
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-2.json'), { force: true });
  docling.setFailPages({ 2: 'mock failure keeps page 2 missing' });
  const page1 = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json();
  const extra = await j(`${service.base}/api/documents/${docId}/pages/1/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      parseId: page1.parse.parseId,
      source: { kind: 'selection', text: 'browser keeps local selection' },
    }),
  });
  expect(extra.status).toBe(201);
  // 阅读视图打开在第 1 页（已解析，无自动解析；后台对第 2 页的调度固定失败）。
  await j(`${service.base}/api/documents/${docId}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 1, zoom: 1.0 }),
  });

  await openReader(page, docId);

  // 冲突页数：已有 7、缺失 1。
  await importBundleFile(page, bundlePath);
  await expect(page.locator('#bundle-conflict-summary')).toContainText('冲突（已有解析成果）页数：7');
  await expect(page.locator('#bundle-conflict-summary')).toContainText('缺失页数：1');

  // 取消：零写入（本地独有译文仍在、第 2 页仍无成功解析）。
  await page.locator('#bundle-conflict-view button[value="cancel"]').click();
  await expect(page.locator('#bundle-dialog')).toBeHidden();
  const keptList = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
  ).json();
  expect(keptList.translations.some((t) => t.sourceText === 'browser keeps local selection')).toBe(true);
  const page2Status = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/parse`)
  ).json();
  expect(page2Status.status).not.toBe('succeeded');

  // 仅导入缺失页面：补缺第 2 页，已有页解析与译文（含本地独有译文）不触碰。
  await importBundleFile(page, bundlePath);
  await page.locator('#bundle-dialog button[value="missing"]').click();
  await expect(page.locator('#bundle-dialog')).toBeHidden();
  await expect(page.locator('#bundle-status')).toContainText('导入完成：写入 1 页');
  await expect(page.locator('#bundle-status')).toContainText('覆盖已有 0、补缺 1');
  const page2After = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/2/parse/result`)
  ).json();
  expect(page2After.parse.parseId).toBe(bundlePage2ParseId);
  const keptAfter = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
  ).json();
  expect(keptAfter.translations.some((t) => t.sourceText === 'browser keeps local selection')).toBe(true);

  // 覆盖已有页面：包内页解析 + 绑定译文整体替换（本地独有译文被清除）。
  await importBundleFile(page, bundlePath);
  await page.locator('#bundle-dialog button[value="overwrite"]').click();
  await expect(page.locator('#bundle-dialog')).toBeHidden();
  await expect(page.locator('#bundle-status')).toContainText('导入完成：写入 8 页');
  await expect(page.locator('#bundle-status')).toContainText('覆盖已有 8、补缺 0');
  const replaced = await (
    await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
  ).json();
  expect(replaced.translations.some((t) => t.sourceText === 'browser keeps local selection')).toBe(false);
  expect(replaced.translations.length).toBe(bundle.pages[0].translations.length);

  // 面板就地刷新：当前页（第 1 页）块译文恢复、本地独有选文译文不再出现。
  await expect(
    page.locator('.block-translation[data-source-kind="block"][data-translation-state="done"]'),
  ).toBeVisible();
  await expect(page.locator('.block-translation[data-source-kind="selection"]')).toHaveCount(0);
  docling.setFailPages(null);
});

test('错误 PDF（内容身份不符）与无效成果包：明确失败提示，零写入', async ({ page }) => {
  await openReader(page, docBId);

  // 用文档 A 的成果包导入文档 B：内容身份不符 → 仅可关闭，本地成果不受影响。
  const bundleAPath = path.join(tmpDir, 'doc-a-bundle.json');
  const res = await fetch(`${service.base}/api/documents/${docId}/bundle`);
  fs.writeFileSync(bundleAPath, await res.text());
  await importBundleFile(page, bundleAPath);
  await expect(page.locator('#bundle-dialog-message')).toContainText('内容身份不匹配');
  await expect(page.locator('#bundle-dialog-message')).toContainText('未写入任何成果');
  await expect(page.locator('#bundle-conflict-view')).toBeHidden();
  await expect(page.locator('#bundle-error-actions')).toBeVisible();
  await page.locator('#bundle-error-actions button[value="cancel"]').click();
  await expect(page.locator('#bundle-dialog')).toBeHidden();

  const page1 = await (await fetch(`${service.base}/api/documents/${docBId}/pages/1/parse/result`)).json();
  const list = await (await fetch(`${service.base}/api/documents/${docBId}/pages/1/translations`)).json();
  expect(list.translations).toEqual([]);
  expect(page1.parse.parseId).toBeTruthy();

  // 无效成果包（kind 不符）：格式无效提示，零写入。
  const badPath = path.join(tmpDir, 'invalid.readeva.json');
  fs.writeFileSync(badPath, JSON.stringify({ kind: 'nope', formatVersion: 1 }));
  await importBundleFile(page, badPath);
  await expect(page.locator('#bundle-dialog-message')).toContainText('成果包格式无效');
  await expect(page.locator('#bundle-dialog-message')).toContainText('kind 不符');
  await page.locator('#bundle-error-actions button[value="cancel"]').click();
  await expect(page.locator('#bundle-dialog')).toBeHidden();
  const page1After = await (
    await fetch(`${service.base}/api/documents/${docBId}/pages/1/parse/result`)
  ).json();
  expect(page1After.parse.parseId).toBe(page1.parse.parseId);
});
