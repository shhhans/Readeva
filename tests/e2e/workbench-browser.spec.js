import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
// 第 2 页：仅图片（底层文字单元不可用 → 明确提示）；第 3 页：内容块 + 底层文字单元
// （3 个列表项合并为 1 块、1 个缺位置单元、1 个 furniture 单元）；第 4 页：内容块齐全。
const PICTURE_ONLY_DOC = path.resolve('tests/fixtures/docling/picture-only-page.json');
const WORKBENCH_DOC = path.resolve('tests/fixtures/docling/workbench-page.json');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');

// 串行：实验全局一次一个；mock 调用记录按页累计，用例间用基线隔离。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let workbenchDir;

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-workbench-browser-'));
  mock = await startMockDocling({ byPage: { 2: PICTURE_ONLY_DOC, 3: WORKBENCH_DOC, 4: PAGE3_DOC } });
  service = await startService({
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });
});

test.afterAll(async () => {
  await stopService(service);
  await mock.close();
  fs.rmSync(workbenchDir, { recursive: true, force: true });
});

function mockConvertsFor(filename) {
  return mock.requests.filter((r) => r.kind === 'convert' && r.filename === filename);
}

async function openWorkbench(page) {
  await page.goto(`${service.base}/workbench.html`);
  await expect(page.locator('h1')).toHaveText('Docling 解析实验台');
}

/** 选择本地 PDF 并等待原页渲染完成（独立页面：选择文件 → 上传 → PDF.js 展示）。 */
async function selectLocalPdf(page) {
  await openWorkbench(page);
  await page.setInputFiles('#workbench-file-input', FIXTURE_A);
  await expect(page.locator('#workbench-doc-name')).toHaveText('sample-a.pdf · 8 页');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', /^\d+$/);
  await expect(page.locator('#wb-page-total')).toHaveText('8');
}

async function jumpToPage(page, number) {
  await page.fill('#wb-page-input', String(number));
  await page.press('#wb-page-input', 'Enter');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', String(number));
}

async function clickRun(page) {
  await page.click('#wb-run');
}

async function waitRunBadge(page, status, timeout = 20000) {
  await expect(page.locator('#wb-run-badge')).toHaveClass(new RegExp(`wb-run-${status}`), { timeout });
  await expect(page.locator('#wb-run-badge')).toHaveText(
    { running: '运行中', succeeded: '成功', failed: '失败' }[status],
  );
}

test('独立页面：选择本地 PDF 并翻阅；翻页不触发解析', async ({ page }) => {
  await selectLocalPdf(page);

  // 翻页只浏览：连续翻页 + 跳页都不产生任何解析提交。
  await page.click('#wb-page-next');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '2');
  await page.click('#wb-page-next');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '3');
  await jumpToPage(page, 7);
  await page.click('#wb-page-prev');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '6');
  expect(mock.convertCalls()).toBe(0);

  // 未运行时右侧面板提示手动运行语义。
  await expect(page.locator('#wb-page-notice')).toContainText('还没有运行结果');
  await expect(page.locator('#wb-page-notice')).toContainText('翻页只浏览，不自动解析');
});

test('点击运行只提交当前页：状态与耗时可见，运行结束后可再次运行', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await clickRun(page);

  // 运行状态可见（运行绑定第 3 页）。
  await waitRunBadge(page, 'running');
  await expect(page.locator('#wb-run-title')).toContainText('第 3 页');
  // 运行中再次运行被禁用（一次只运行一个实验）。
  await expect(page.locator('#wb-run')).toBeDisabled();

  // 只提交当前页：mock 仅收到 page-3.pdf 一次。
  await expect.poll(() => mockConvertsFor('page-3.pdf').length, { timeout: 5000 }).toBe(1);
  expect(mockConvertsFor('page-1.pdf')).toHaveLength(0);

  // 成功：状态徽标 + 服务端耗时展示。
  await waitRunBadge(page, 'succeeded');
  await expect(page.locator('#wb-run-title')).toHaveText('第 3 页解析成功');
  await expect(page.locator('#wb-run-meta')).toContainText('耗时');
  await expect(page.locator('#wb-run-meta')).toContainText('ms');
  await expect(page.locator('#wb-run-meta')).toContainText('结果已归属第 3 页');
  await expect(page.locator('#wb-run')).toBeEnabled();
});

test('bbox 覆盖与编号：点击高亮，右侧显示完整文字、类型和编号', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await clickRun(page);
  await waitRunBadge(page, 'succeeded');

  // 左侧覆盖：4 个最终内容块全部带位置 → 4 个带编号的覆盖框。
  await expect(page.locator('.wb-box')).toHaveCount(4);
  for (let i = 0; i < 4; i += 1) {
    await expect(page.locator(`.wb-box[data-item-number="${i + 1}"]`)).toHaveCount(1);
  }

  // 点击覆盖框 → 高亮 + 右侧显示完整文字、类型和编号。
  await page.click('.wb-box[data-item-id="b1"]');
  await expect(page.locator('.wb-box[data-item-id="b1"]')).toHaveClass(/active/);
  await expect(page.locator('#wb-detail')).toBeVisible();
  await expect(page.locator('#wb-detail-number')).toHaveText('第 2 块');
  await expect(page.locator('#wb-detail-type')).toHaveText('段落');
  const fullText =
    'Final content blocks and underlying text units are inspected side by side in the workbench.';
  await expect(page.locator('#wb-detail-text')).toHaveText(fullText);

  // 切换选中：点击右侧列表项 → 原页对应覆盖框高亮（列表块的完整文字为逐项合并）。
  await page.click('.wb-item[data-item-id="b3"]');
  await expect(page.locator('.wb-box[data-item-id="b3"]')).toHaveClass(/active/);
  await expect(page.locator('.wb-box[data-item-id="b1"]')).not.toHaveClass(/active/);
  await expect(page.locator('#wb-detail-number')).toHaveText('第 4 块');
  await expect(page.locator('#wb-detail-type')).toHaveText('列表');
  await expect(page.locator('#wb-detail-text')).toHaveText(
    ['First list item with a position.', 'Second list item with a position.'].join('\n') +
      '\nThird list item deliberately has no provenance, so it must still be inspectable without a position.',
  );
});

test('运行绑定提交时的页面：运行中翻页不会把返回结果覆盖到其他页', async ({ page }) => {
  await selectLocalPdf(page);
  mock.setConvertDelay(900);
  await jumpToPage(page, 4);
  await clickRun(page);
  await waitRunBadge(page, 'running');

  // 运行中翻页：第 5 页没有自己的运行结果，不得显示第 4 页的结果。
  await jumpToPage(page, 5);
  await expect(page.locator('.wb-box')).toHaveCount(0);
  await expect(page.locator('#wb-page-notice')).toContainText('第 5 页还没有运行结果');
  await expect(page.locator('#wb-inspect')).toBeHidden();
  // 翻页本身不触发任何新解析提交。
  const convertsDuringRun = mock.convertCalls();
  expect(mockConvertsFor('page-5.pdf')).toHaveLength(0);

  // 运行完成：结果仍归属第 4 页（状态卡不改页），第 5 页不受影响。
  await waitRunBadge(page, 'succeeded');
  await expect(page.locator('#wb-run-title')).toHaveText('第 4 页解析成功');
  await expect(page.locator('#wb-run-meta')).toContainText('结果已归属第 4 页');
  await expect(page.locator('.wb-box')).toHaveCount(0);
  expect(mock.convertCalls()).toBe(convertsDuringRun);

  // 翻回第 4 页：运行结果按归属页恢复展示。
  await jumpToPage(page, 4);
  await expect(page.locator('.wb-box')).toHaveCount(6); // page-3.json：7 块中 6 块带位置
  await expect(page.locator('#wb-inspect')).toBeVisible();
  mock.setConvertDelay(0);
});

test('可切换底层文字单元 bbox 并检查文字；缺位置的单元不阻止文字检查', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await clickRun(page);
  await waitRunBadge(page, 'succeeded');

  // 切换到底层文字单元：7 个单元中 6 个带位置（列表项独立成框、furniture 单元保留）。
  await page.check('input[name="wb-layer"][value="units"]');
  await expect(page.locator('.wb-box')).toHaveCount(6);
  await expect(page.locator('#wb-items .wb-item')).toHaveCount(7);
  // 缺位置的单元在右侧列表标记「无位置」，仍可点击检查文字。
  const noPosItem = page.locator('.wb-item[data-item-id="t5"]');
  await expect(noPosItem).toHaveAttribute('data-has-position', 'false');
  await expect(noPosItem).toContainText('无位置');

  // 点击 furniture 单元覆盖框：类型带版面装饰标记，文字完整展示。
  await page.click('.wb-box[data-item-id="t6"]');
  await expect(page.locator('.wb-box[data-item-id="t6"]')).toHaveClass(/active/);
  await expect(page.locator('#wb-detail-number')).toHaveText('第 7 单元');
  await expect(page.locator('#wb-detail-type')).toHaveText('page_footer · 版面装饰');
  await expect(page.locator('#wb-detail-text')).toHaveText(
    'Workbench fixture footer kept as a furniture text unit',
  );

  // 点击缺位置的单元：无覆盖框可高亮，但右侧详情仍显示完整文字（缺位置不阻止检查）。
  await noPosItem.click();
  await expect(page.locator('#wb-detail-number')).toHaveText('第 6 单元');
  await expect(page.locator('#wb-detail-type')).toHaveText('list_item');
  await expect(page.locator('#wb-detail-position')).toHaveAttribute('data-has-position', 'false');
  await expect(page.locator('#wb-detail-text')).toHaveText(
    'Third list item deliberately has no provenance, so it must still be inspectable without a position.',
  );
  await expect(page.locator('.wb-box.active')).toHaveCount(0);

  // 底层与最终层级是两套独立编号：切回最终内容块，覆盖框回到 4 个。
  await page.check('input[name="wb-layer"][value="blocks"]');
  await expect(page.locator('.wb-box')).toHaveCount(4);
  await expect(page.locator('#wb-items .wb-item')).toHaveCount(4);
});

test('底层文字单元不可用：明确提示，最终内容块仍可检查', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 2);
  await clickRun(page);
  await waitRunBadge(page, 'succeeded');

  // 图片页解析成功；切到底层文字单元 → 明确提示不可用（与「有单元但缺位置」区分）。
  await page.check('input[name="wb-layer"][value="units"]');
  await expect(page.locator('#wb-units-unavailable')).toBeVisible();
  await expect(page.locator('#wb-units-unavailable')).toContainText(
    '本次解析输出未提供底层文字单元',
  );
  await expect(page.locator('#wb-items')).toBeHidden();
  await expect(page.locator('.wb-box')).toHaveCount(0);

  // 最终内容块不受影响：图片块可点击检查（类型与内容可见）。
  await page.check('input[name="wb-layer"][value="blocks"]');
  await expect(page.locator('#wb-units-unavailable')).toBeHidden();
  await expect(page.locator('.wb-box')).toHaveCount(1);
  await page.click('.wb-item[data-item-id="b0"]');
  await expect(page.locator('#wb-detail-type')).toHaveText('图片');
  await expect(page.locator('#wb-detail-text')).toHaveText('（图片资源，无文本）');
});

test('失败原因可见；失败后可再次运行', async ({ page }) => {
  await selectLocalPdf(page);
  mock.setFailPages({ 6: 'mock workbench browser failure' });
  await jumpToPage(page, 6);
  await clickRun(page);
  await waitRunBadge(page, 'failed');

  await expect(page.locator('#wb-run-title')).toHaveText('第 6 页解析失败');
  await expect(page.locator('#wb-run-error')).toContainText('mock workbench browser failure');
  await expect(page.locator('#wb-run-meta')).toContainText('耗时');
  // 失败后运行按钮可用，可再次运行。
  await expect(page.locator('#wb-run')).toBeEnabled();

  mock.setFailPages(null);
  await clickRun(page);
  await waitRunBadge(page, 'succeeded');
  await expect(page.locator('#wb-run-title')).toHaveText('第 6 页解析成功');
  await expect
    .poll(() => mockConvertsFor('page-6.pdf').length, { timeout: 5000 })
    .toBe(2); // 失败 1 次 + 重试 1 次
});
