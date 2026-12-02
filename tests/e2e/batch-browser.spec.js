import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-minimax-key';

/**
 * Issue #36 批量重新解析（浏览器完整流程）：
 *
 * - 阅读视图为当前打开的整份 PDF 提供「仅解析失败页」与「全部重新解析」入口；
 * - 全部重新解析前经确认对话框提示「成功替换的页面会清除旧译文」，取消零请求；
 * - 批量进度（完成数量/失败页数）在面板批量状态行可见；
 * - 当前页随批量重解析完成自动刷新（新内容替换 + 旧译文清除）；
 * - 失败保留旧成果（重解析失败页展示原因与重试入口，旧内容保留）。
 */
test.describe.configure({ mode: 'serial' });

let mock;
let minimax;
let service;
let docIdA;
let docIdB;

async function importPdf(base, buffer, name) {
  const res = await fetch(`${base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': name },
    body: buffer,
  });
  return (await res.json()).document.id;
}

async function openReader(page, docId) {
  await page.goto(`${service.base}/#/`);
  await page.goto(`${service.base}/#/read/${docId}`);
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
}

/** 等待整本调度平静（无排队/运行中）并可断言成功页数。 */
async function waitProgressSettled(page, docId, succeeded) {
  await expect
    .poll(
      async () => {
        const res = await page.evaluate(async (id) => {
          const r = await fetch(`/api/documents/${id}/parse/progress`);
          return r.json();
        }, docId);
        return { succeeded: res.succeeded, running: res.running, queued: res.queued };
      },
      { timeout: 30000 },
    )
    .toEqual({ succeeded, running: 0, queued: 0 });
}

test.beforeAll(async () => {
  mock = await startMockDocling({ byPage: { 3: PAGE3_DOC } });
  minimax = await startMockMinimax();
  service = await startService({
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_PARSE_CONCURRENCY: '1',
    },
  });
  docIdA = await importPdf(service.base, fs.readFileSync(FIXTURE_A), 'sample-a.pdf');
  docIdB = await importPdf(service.base, fs.readFileSync(FIXTURE_B), 'sample-b.pdf');
  // sample-a 全部 8 页预解析成功（全部重新解析从「整本已有成果」出发）。
  for (const page of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await fetch(`${service.base}/api/documents/${docIdA}/pages/${page}/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docIdA}/pages/${page}/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
  }
});

test.afterAll(async () => {
  await stopService(service);
  await mock.close();
  await minimax.close();
});

test('全部重新解析：确认对话框提示清除旧译文，取消零请求', async ({ page }) => {
  await openReader(page, docIdA);
  await expect(page.locator('#parse-batch')).toBeVisible();
  await expect(page.locator('#batch-retry-failed')).toBeVisible();
  await expect(page.locator('#batch-reparse-all')).toBeVisible();

  // 请求跟踪：取消时不得发出 reparse-all 请求。
  const reparseAllRequests = [];
  page.on('request', (req) => {
    if (req.url().includes('/parse/reparse-all')) reparseAllRequests.push(req.url());
  });

  await page.locator('#batch-reparse-all').click();
  const dialog = page.locator('#reparse-all-dialog');
  await expect(dialog).toBeVisible();
  // 提示成功替换的页面会清除旧译文（AC8）。
  await expect(dialog).toContainText('清除');
  await expect(dialog).toContainText('旧译文');

  // 取消：对话框关闭，零请求。
  await dialog.locator('button[value="cancel"]').click();
  await expect(dialog).toBeHidden();
  expect(reparseAllRequests).toEqual([]);
});

test('仅解析失败页：无失败页时明确反馈（零转换提交）', async ({ page }) => {
  // sample-a 整本已成功（beforeAll）：无运行失败且无结果的页。
  await openReader(page, docIdA);
  const convertBaseline = mock.convertCalls();
  await page.locator('#batch-retry-failed').click();
  await expect(page.locator('#parse-batch-status')).toContainText('没有运行失败');
  await expect.poll(async () => mock.convertCalls(), { timeout: 5000 }).toBe(convertBaseline); // 未选中任何页：零转换提交
  await expect(page.locator('#parse-batch-status')).toBeHidden({ timeout: 8000 }); // 短提示自动消失
});

test('全部重新解析：确认后逐页执行，状态行显示完成数量，替换清除旧译文', async ({ page }) => {
  await openReader(page, docIdA);

  // 翻译页 1 一个块（绑定当前解析身份），重解析替换后旧译文应被清除。
  await page.locator('.parse-block[data-block-id="b1"] .block-translate-button').click();
  const card = page.locator('.block-translation').first();
  await expect(card).toBeVisible({ timeout: 15000 });

  // 重解析期间统一返回不同内容 → 各页 parseId 变化（替换语义）。
  mock.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  await page.locator('#batch-reparse-all').click();
  const dialog = page.locator('#reparse-all-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('#reparse-all-confirm').click();
  await expect(dialog).toBeHidden();

  // 批量状态行可见且显示完成数量（轮询到全部完成：完成 8/8）。
  const statusLine = page.locator('#parse-batch-status');
  await expect(statusLine).toBeVisible();
  await expect(statusLine).toContainText('全部重新解析');
  await expect(statusLine).toContainText('完成 8/8', { timeout: 45000 });

  // 当前页（第 1 页）随批量重解析完成自动刷新：新内容出现（page-3 fixture 的小节标题），
  // 旧解析身份绑定的译文卡片被清除（替换即清除，AC9）。
  await expect(page.locator('#parse-content')).toContainText('Cabin equipment checks', {
    timeout: 15000,
  });
  await expect(page.locator('.block-translation')).toHaveCount(0, { timeout: 15000 });
  const list = await page.evaluate(async (id) => {
    const res = await fetch(`/api/documents/${id}/pages/1/translations`);
    return res.json();
  }, docIdA);
  expect(list.translations).toEqual([]);

  // 批量完成后按钮恢复可用。
  await expect(page.locator('#batch-reparse-all')).toBeEnabled();
  mock.setBehavior(null);
});

test('仅解析失败页：失败页重试后恢复，状态行显示完成 1/1', async ({ page }) => {
  // sample-b（4 页）全部空闲：注入页 4 失败后打开阅读视图 → 调度页 1-3 成功、页 4 运行失败。
  mock.setFailPages({ 4: 'boom: page 4 conversion failed' });
  await openReader(page, docIdB);
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/4/parse`);
      return (await r.json()).status;
    })
    .toBe('failed');
  mock.setFailPages({});
  await waitProgressSettled(page, docIdB, 3);

  // 仅解析失败页 → 仅选中页 4 → 完成后页 4 恢复。
  const convertsBefore = mock.convertCalls();
  await page.locator('#batch-retry-failed').click();
  const statusLine = page.locator('#parse-batch-status');
  await expect(statusLine).toContainText('重试失败页');
  await expect(statusLine).toContainText('完成 1/1', { timeout: 30000 });
  await expect.poll(async () => mock.convertCalls(), { timeout: 15000 }).toBe(convertsBefore + 1); // 仅页 4 一页转换
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/4/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await waitProgressSettled(page, docIdB, 4);
});

test('批量进行中翻页：选中失败页全部重试，进度完成且入口恢复可用', async ({ page }) => {
  // 造两个真实失败页：外部删除页 3/4 记录 → 注入失败重新解析。
  mock.setFailPages({ 3: 'boom 3', 4: 'boom 4' });
  fs.rmSync(path.join(service.dataDir, 'parses', docIdB, 'page-3.json'), { force: true });
  fs.rmSync(path.join(service.dataDir, 'parses', docIdB, 'page-4.json'), { force: true });
  await fetch(`${service.base}/api/documents/${docIdB}/pages/3/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/3/parse`);
      return (await r.json()).status;
    })
    .toBe('failed');
  await fetch(`${service.base}/api/documents/${docIdB}/pages/4/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/4/parse`);
      return (await r.json()).status;
    })
    .toBe('failed');
  mock.setFailPages({});
  await openReader(page, docIdB);
  await waitProgressSettled(page, docIdB, 2); // 页 1/2 成功、页 3/4 失败

  // 仅解析失败页（并发 1）：首个失败页派发、另一页排队。
  await page.locator('#batch-retry-failed').click();
  const statusLine = page.locator('#parse-batch-status');
  await expect(statusLine).toContainText('重试失败页');

  // 批量进行中翻页（阅读位置上报重排队列）：排队失败页不得被丢弃（Spec B1）。
  await page.locator('#page-next').click();
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '2');

  // 批次仍完成：状态行「完成 2/2」，批量入口恢复可用（不被进行中批次永久禁用）。
  await expect(statusLine).toContainText('完成 2/2', { timeout: 30000 });
  await expect(page.locator('#batch-retry-failed')).toBeEnabled();
  await expect(page.locator('#batch-reparse-all')).toBeEnabled();
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/3/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docIdB}/pages/4/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await waitProgressSettled(page, docIdB, 4);
  // 回到第 1 页收尾：等待阅读位置落盘（400ms 去抖），后续用例 openReader 依赖服务器保存的位置。
  await page.locator('#page-prev').click();
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
  await expect
    .poll(
      async () => {
        const r = await fetch(`${service.base}/api/documents/${docIdB}/progress`);
        return (await r.json()).progress.page;
      },
      { timeout: 5000 },
    )
    .toBe(1);
});

test('全部重新解析：失败保留旧成果，状态行显示失败页数', async ({ page }) => {
  // sample-b 整本成功（上一用例）。页 2 重解析失败 → 旧成果保留。
  await openReader(page, docIdB);
  await waitProgressSettled(page, docIdB, 4);
  mock.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  mock.setFailPages({ 2: 'boom: batch reparse failed' });
  await page.locator('#batch-reparse-all').click();
  const dialog = page.locator('#reparse-all-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('#reparse-all-confirm').click();

  // 批量状态行：完成 3/4 · 失败 1。
  const statusLine = page.locator('#parse-batch-status');
  await expect(statusLine).toContainText('失败 1', { timeout: 30000 });
  await expect(statusLine).toContainText('完成 3/4', { timeout: 30000 });

  // 页 2：重解析失败反馈（已保留原解析与译文）+ 就地重试入口；旧内容保留。
  await page.locator('#page-next').click();
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '2');
  const entry = page.locator('#parse-state .parse-entry');
  await expect(entry).toContainText('重新解析失败');
  await expect(entry).toContainText('已保留原解析与译文');
  await expect(page.locator('.parse-entry-retry').first()).toBeVisible();
  // 旧内容（default fixture 的标题）仍在（重解析失败不替换）。
  await expect(page.locator('#parse-content')).toContainText('Inflight Service Manual (fixture)');

  // 翻页离开再回来：失败反馈保留（会话内存反馈在会话内持续）。
  await page.locator('#page-prev').click();
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
  await page.locator('#page-next').click();
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '2');
  await expect(page.locator('#parse-state .parse-entry')).toContainText('重新解析失败');

  mock.setBehavior(null);
  mock.setFailPages({});
});
