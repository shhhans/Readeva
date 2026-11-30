import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const WORKBENCH_DOC = path.resolve('tests/fixtures/docling/workbench-page.json');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');

// 串行：实验全局一次一个；保存/恢复/比较状态按顺序流转。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let workbenchDir;

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-snap-browser-'));
  mock = await startMockDocling({ byPage: { 3: WORKBENCH_DOC, 4: PAGE3_DOC } });
  service = await startService({
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });
});

test.afterAll(async () => {
  await stopService(service);
  await mock.close();
  fs.rmSync(workbenchDir, { recursive: true, force: true });
});

async function openWorkbench(page) {
  await page.goto(`${service.base}/workbench.html`);
  await expect(page.locator('h1')).toHaveText('Docling 解析实验台');
  await expect(page.locator('#wb-config-version')).toHaveText('Docling 2.153.0（运行服务实际版本）');
}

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

async function runAndWaitSucceeded(page) {
  await page.click('#wb-run');
  await expect(page.locator('#wb-run-badge')).toHaveClass(/wb-run-running/);
  await expect(page.locator('#wb-run-badge')).toHaveClass(/wb-run-succeeded/, { timeout: 20000 });
  await expect(page.locator('#wb-unsaved-badge')).toBeVisible();
}

function expItem(page, label) {
  return page.locator('.wb-exp-item', { hasText: label });
}

test('保存实验：默认标签页码+时间可自定义；保存后进入已保存实验列表', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await runAndWaitSucceeded(page);

  // 默认标签 = 页码与时间（可直接保存）。
  const defaultLabel = await page.locator('#wb-save-label').inputValue();
  expect(defaultLabel).toMatch(/^第3页 \d{2}:\d{2}:\d{2}$/);
  await page.click('#wb-save');
  await expect(page.locator('#wb-saved-note')).toBeVisible();
  await expect(page.locator('#wb-saved-note')).toContainText(defaultLabel);
  await expect(expItem(page, defaultLabel)).toHaveCount(1);
  await expect(page.locator('#wb-saved-note')).toContainText('未保存实验');
  // 保存后按钮防重复。
  await expect(page.locator('#wb-unsaved-badge')).toBeHidden();

  // 自定义标签：新运行（未保存结果）→ 修改标签保存。
  await runAndWaitSucceeded(page);
  await page.fill('#wb-save-label', '精确表格模式');
  await page.click('#wb-save');
  await expect(page.locator('#wb-saved-note')).toContainText('精确表格模式');
  await expect(expItem(page, '精确表格模式')).toHaveCount(1);
});

test('切换标签恢复参数、结果与原页；bbox 检查随恢复可用', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await runAndWaitSucceeded(page);
  await page.fill('#wb-save-label', '恢复样例');
  await page.click('#wb-save');
  await expect(page.locator('#wb-saved-note')).toContainText('恢复样例');

  // 修改配置（table_mode → accurate）并翻到其他页。
  await page.selectOption('.wb-field[data-key="table_mode"] select', 'accurate');
  await jumpToPage(page, 6);

  // 点击标签恢复：跳回原页、结果与 bbox 检查恢复、参数回到快照值。
  await expItem(page, '恢复样例').locator('.wb-exp-open').click();
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '3');
  await expect(page.locator('#wb-run-title')).toContainText('已打开实验：恢复样例');
  await expect(page.locator('#wb-run-meta')).toContainText('第 3 页 · 已保存快照');
  await expect(page.locator('.wb-field[data-key="table_mode"] select')).toHaveValue('fast');
  await expect(page.locator('#wb-config-json')).toHaveValue(/"table_mode": "fast"/);
  // 结果恢复：4 个带位置内容块的覆盖框与右侧检查列表。
  await expect(page.locator('.wb-box')).toHaveCount(4);
  await expect(page.locator('#wb-items .wb-item')).toHaveCount(4);
  await page.click('.wb-box[data-item-id="b1"]');
  await expect(page.locator('.wb-box[data-item-id="b1"]')).toHaveClass(/active/);
  await expect(page.locator('#wb-detail-type')).toHaveText('段落');
  // 底层文字单元也随快照恢复。
  await page.check('input[name="wb-layer"][value="units"]');
  await expect(page.locator('.wb-box')).toHaveCount(6);
  await page.check('input[name="wb-layer"][value="blocks"]');

  // 恢复后修改参数再运行 → 新的未保存实验（保存时新增标签，快照固定）。
  await page.selectOption('.wb-field[data-key="table_mode"] select', 'accurate');
  await runAndWaitSucceeded(page);
  await expect(page.locator('#wb-unsaved-badge')).toBeVisible();
  await page.fill('#wb-save-label', '改后新实验');
  await page.click('#wb-save');
  await expect(expItem(page, '改后新实验')).toHaveCount(1);
  await expect(expItem(page, '恢复样例')).toHaveCount(1); // 原快照保留
});

test('快照固定：已保存实验参数不被后续运行覆盖；原页副本恢复展示', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 4);
  await runAndWaitSucceeded(page);
  await page.fill('#wb-save-label', '第4页基线');
  await page.click('#wb-save');
  await expect(page.locator('#wb-saved-note')).toContainText('第4页基线');

  // 原文档仍在会话中：打开实验直接跳回第 4 页并恢复结果。
  await jumpToPage(page, 7);
  await expItem(page, '第4页基线').locator('.wb-exp-open').click();
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '4');
  await expect(page.locator('#wb-run-title')).toContainText('已打开实验：第4页基线');
  await expect(page.locator('.wb-box')).toHaveCount(6);

  // 修改参数后运行：新未保存实验，参数偏离快照（快照固定）。
  await page.selectOption('.wb-field[data-key="ocr_engine"] select', 'tesserocr');
  await runAndWaitSucceeded(page);
  await expect(page.locator('#wb-effective-json')).toContainText('"ocr_engine": "tesserocr"');
  await expect(page.locator('#wb-unsaved-badge')).toBeVisible();

  // 重新打开原快照：参数与结果回到快照固定值。
  await expItem(page, '第4页基线').locator('.wb-exp-open').click();
  await expect(page.locator('#wb-run-title')).toContainText('已打开实验：第4页基线');
  await expect(page.locator('.wb-field[data-key="ocr_engine"] select')).toHaveValue('auto');
  await expect(page.locator('#wb-effective-json')).toContainText('"ocr_engine": "auto"');
});

test('刷新后已保存实验可打开（原页副本恢复）；重启服务后同样恢复', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);
  await runAndWaitSucceeded(page);
  await page.fill('#wb-save-label', '重启恢复样例');
  await page.click('#wb-save');
  await expect(page.locator('#wb-saved-note')).toContainText('重启恢复样例');
  await expect(expItem(page, '重启恢复样例')).toHaveCount(1);

  // 刷新：标签列表保留；原文档会话已结束（内存注册表仍在服务端，但页面状态重置）。
  await page.reload();
  await expect(page.locator('#wb-config-version')).toHaveText('Docling 2.153.0（运行服务实际版本）');
  await expect(expItem(page, '重启恢复样例')).toHaveCount(1);

  // 重启服务（同数据/实验目录）：快照从磁盘恢复。
  const { port } = service;
  await stopService(service);
  service = await startService({
    dataDir: service.dataDir,
    port: Number(port),
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });

  await openWorkbench(page);
  await expect(expItem(page, '重启恢复样例')).toHaveCount(1);
  await expItem(page, '重启恢复样例').locator('.wb-exp-open').click();

  // 原页副本恢复展示：1 页 PDF（当页单页副本），原页码与结果正确对应。
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', '1');
  await expect(page.locator('#wb-page-total')).toHaveText('1');
  await expect(page.locator('#workbench-doc-name')).toContainText('快照原页副本');
  await expect(page.locator('#workbench-doc-name')).toContainText('原页 3');
  await expect(page.locator('#wb-run-title')).toContainText('已打开实验：重启恢复样例');
  await expect(page.locator('#wb-run-meta')).toContainText('原页展示使用当页单页副本');
  await expect(page.locator('.wb-box')).toHaveCount(4);
  // 快照模式下翻页导航禁用（副本只有当页），运行按钮禁用（返回原文档后再运行）。
  await expect(page.locator('#wb-page-next')).toBeDisabled();
  await expect(page.locator('#wb-run')).toBeDisabled();

  // 返回原文档（重新选择同一 PDF → 内容身份复用）后可继续运行。
  await page.setInputFiles('#workbench-file-input', FIXTURE_A);
  await expect(page.locator('#workbench-doc-name')).toHaveText('sample-a.pdf · 8 页');
  await expect(page.locator('#wb-run')).toBeEnabled();
  // 实验成果不进正式阅读器：书库为空。
  const library = await (await page.request.get(`${service.base}/api/documents`)).json();
  expect(library.documents).toHaveLength(0);
});

test('比较已保存实验的参数差异：标签/页面/结果正确对应', async ({ page }) => {
  await openWorkbench(page);
  await page.locator('#wb-compare summary').click();

  // 前置用例已保存 6 个实验，全部可作比较选择。
  const selectA = page.locator('#wb-compare-a');
  const selectB = page.locator('#wb-compare-b');
  await expect(selectA.locator('option')).toHaveCount(6);
  await expect(selectB.locator('option')).toHaveCount(6);

  // 第 4 页基线（ocr_engine=auto）vs 改后新实验（第 3 页）：差异应含 ocr_engine 与 page 对应信息。
  await selectA.selectOption({ label: '第4页基线（第 4 页）' });
  await selectB.selectOption({ label: '改后新实验（第 3 页）' });
  await page.click('#wb-compare-run');

  const result = page.locator('#wb-compare-result');
  await expect(result).toBeVisible();
  // 对应信息：两侧各自的标签/页码/耗时/parseId。
  await expect(result).toContainText('第4页基线');
  await expect(result).toContainText('第 4 页');
  await expect(result).toContainText('改后新实验');
  await expect(result).toContainText('第 3 页');
  await expect(result).toContainText('parseId');
  // 差异表：表头为两侧标签；差异行含配置字段名与两侧值。
  await expect(result.locator('.wb-compare-table')).toBeVisible();
  const headers = await result.locator('.wb-compare-table th').allTextContents();
  expect(headers).toEqual(['配置字段', '第4页基线', '改后新实验']);
  const rowKeys = await result.locator('.wb-compare-table td:first-child').allTextContents();
  expect(rowKeys).toContain('table_mode');
  await expect(result).toContainText('共 ');
  await expect(result).toContainText('处生效配置差异');

  // 相同配置的两个实验 → 无差异。
  await selectA.selectOption({ label: '恢复样例（第 3 页）' });
  await selectB.selectOption({ label: '重启恢复样例（第 3 页）' });
  await page.click('#wb-compare-run');
  await expect(result).toContainText('两个实验的生效配置无差异');

  // 同一实验比较 → 明确提示。
  await selectB.selectOption({ label: '恢复样例（第 3 页）' });
  await page.click('#wb-compare-run');
  await expect(page.locator('#wb-compare-error')).toContainText('两个不同的实验');
});
