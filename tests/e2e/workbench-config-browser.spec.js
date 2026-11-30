import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const WORKBENCH_DOC = path.resolve('tests/fixtures/docling/workbench-page.json');

// 串行：实验全局一次一个；mock 调用记录按页累计。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let workbenchDir;

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-config-browser-'));
  mock = await startMockDocling({ byPage: { 3: WORKBENCH_DOC } });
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
}

async function selectLocalPdf(page) {
  await openWorkbench(page);
  await page.setInputFiles('#workbench-file-input', FIXTURE_A);
  await expect(page.locator('#workbench-doc-name')).toHaveText('sample-a.pdf · 8 页');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', /^\d+$/);
}

async function jumpToPage(page, number) {
  await page.fill('#wb-page-input', String(number));
  await page.press('#wb-page-input', 'Enter');
  await expect(page.locator('#wb-viewer')).toHaveAttribute('data-page', String(number));
}

/** 展开完整 JSON 编辑器（默认折叠；测试直接置 open，不依赖折叠态）。 */
async function openJsonEditor(page) {
  await page.locator('#wb-json-editor').evaluate((el) => {
    el.open = true;
  });
  await expect(page.locator('#wb-config-json')).toBeVisible();
}

test('配置面板：按运行服务实际版本展示全部管线配置（分组折叠/默认值/引擎分支）', async ({ page }) => {
  await openWorkbench(page);

  // 版本来自运行服务（/config-catalog）。
  await expect(page.locator('#wb-config-version')).toHaveText('Docling 2.153.0（运行服务实际版本）');

  // 分组折叠展示：多组存在，每组可折叠展开。
  const groups = page.locator('.wb-config-group');
  await expect(groups.first()).toBeVisible();
  const groupNames = await page.locator('.wb-group-name').allTextContents();
  expect(groupNames.length).toBeGreaterThanOrEqual(3);

  // 全部字段都有「默认」值展示（控件与默认值并存，未隐藏任何配置）。
  const fieldTitles = await page.locator('.wb-field-title').allTextContents();
  expect(fieldTitles.length).toBeGreaterThanOrEqual(10);
  const defaultTags = await page.locator('.wb-field-default').allTextContents();
  expect(defaultTags.length).toBe(fieldTitles.length);
  expect(defaultTags.join(' ')).toContain('默认: ["json"]');
  expect(defaultTags.join(' ')).toContain('默认: embedded');

  // 引擎分支为 select 控件，含全部可选引擎（来自运行服务目录）。
  const engineSelect = page.locator('.wb-field[data-key="ocr_engine"] select');
  await expect(engineSelect).toBeVisible();
  const options = await engineSelect.locator('option').allTextContents();
  expect(options).toEqual(['自动（按可用引擎选择）', 'EasyOCR', 'Tesseract（tesserocr）', 'RapidOCR']);

  // 引擎分支字段按 requires 显隐：vlm_model 默认隐藏（pipeline=standard），切到 vlm 后出现。
  await expect(page.locator('.wb-field[data-key="vlm_model"]')).toBeHidden();
  await page.selectOption('.wb-field[data-key="pipeline"] select', 'vlm');
  await expect(page.locator('.wb-field[data-key="vlm_model"]')).toBeVisible();
  await page.selectOption('.wb-field[data-key="pipeline"] select', 'standard');
  await expect(page.locator('.wb-field[data-key="vlm_model"]')).toBeHidden();

  // 折叠交互：折叠组后字段不可见，展开后恢复。
  const firstGroup = groups.first();
  await firstGroup.locator('summary').click();
  await expect(firstGroup.locator('.wb-field').first()).toBeHidden();
  await firstGroup.locator('summary').click();
  await expect(firstGroup.locator('.wb-field').first()).toBeVisible();
});

test('控件与 JSON 表达同一配置：双向同步', async ({ page }) => {
  await openWorkbench(page);
  await openJsonEditor(page);
  const json = page.locator('#wb-config-json');

  // 控件改动 → JSON 同步（table_mode fast → accurate）。
  await page.selectOption('.wb-field[data-key="table_mode"] select', 'accurate');
  await expect(json).toHaveValue(/"table_mode": "accurate"/);
  // 修改标记与修改计数更新（分组摘要 + 面板头）。
  await expect(page.locator('.wb-field[data-key="table_mode"] .wb-field-modified')).toBeVisible();
  await expect(page.locator('#wb-config-modified')).toHaveText('已修改 1 项');

  // 布尔控件 → JSON 同步。
  await page.check('.wb-field[data-key="force_ocr"] input[type="checkbox"]');
  await expect(json).toHaveValue(/"force_ocr": true/);
  await expect(page.locator('#wb-config-modified')).toHaveText('已修改 2 项');

  // JSON 编辑 → 控件同步（改回 fast + ocr_engine）。
  const text = await json.inputValue();
  const updated = JSON.parse(text);
  updated.table_mode = 'fast';
  updated.ocr_engine = 'tesserocr';
  await json.fill(JSON.stringify(updated, null, 2));
  await page.click('#wb-json-apply');
  await expect(page.locator('.wb-field[data-key="table_mode"] select')).toHaveValue('fast');
  await expect(page.locator('.wb-field[data-key="ocr_engine"] select')).toHaveValue('tesserocr');
  await expect(json).toHaveValue(/"table_mode": "fast"/);

  // 重置为默认：控件与 JSON 回到默认，修改标记清零。
  await page.click('#wb-config-reset');
  await expect(page.locator('.wb-field[data-key="ocr_engine"] select')).toHaveValue('auto');
  await expect(json).toHaveValue(/"table_mode": "fast"/);
  await expect(json).toHaveValue(/"ocr_engine": "auto"/);
  await expect(page.locator('#wb-config-modified')).toBeHidden();
});

test('非法 JSON 与非法配置明确提示，且不改动当前控件配置', async ({ page }) => {
  await openWorkbench(page);
  await openJsonEditor(page);
  const json = page.locator('#wb-config-json');
  const error = page.locator('#wb-json-error');

  // 先做一个已知修改（作为不希望被改动的基准）。
  await page.selectOption('.wb-field[data-key="table_mode"] select', 'accurate');

  // 非法 JSON 语法：明确提示 + 控件不变。
  await json.fill('{ table_mode: ');
  await page.click('#wb-json-apply');
  await expect(error).toBeVisible();
  await expect(error).toContainText('JSON 解析失败');
  await expect(page.locator('.wb-field[data-key="table_mode"] select')).toHaveValue('accurate');

  // 非法配置（未知字段 + 非法枚举值）：逐条明确提示 + 控件不变。
  await json.fill(JSON.stringify({ table_mode: 'accurate', ocr_engine: 'not-an-engine', unknown_key: 1 }));
  await page.click('#wb-json-apply');
  await expect(error).toContainText('配置校验失败（共 2 处问题，未应用）');
  await expect(error).toContainText('未知配置字段「unknown_key」');
  await expect(error).toContainText('「not-an-engine」不是有效选项');
  await expect(page.locator('.wb-field[data-key="table_mode"] select')).toHaveValue('accurate');

  // 合法应用后错误清除。
  await json.fill(JSON.stringify({ table_mode: 'fast' }));
  await page.click('#wb-json-apply');
  await expect(error).toBeHidden();
});

test('依赖与资源状态：缺少资源明确提示（由使用者自行准备，不自动安装）', async ({ page }) => {
  await openWorkbench(page);

  // 资源总览：可用/缺少徽标 + 缺少时说明如何准备。
  const easyocrResource = page.locator('.wb-resource', { hasText: 'easyocr' }).first();
  await expect(easyocrResource).toBeVisible();
  await expect(easyocrResource.locator('.wb-dep-badge.missing')).toBeVisible();
  await expect(easyocrResource).toContainText('自行安装');
  const tesseractResource = page.locator('.wb-resource', { hasText: 'Tesseract 可执行文件' });
  await expect(tesseractResource.locator('.wb-dep-badge.ok')).toBeVisible();

  // 所选引擎分支的依赖随选择刷新：auto 无依赖 → easyocr 缺少（红）→ tesserocr 可用（绿）。
  const deps = page.locator('.wb-field[data-key="ocr_engine"] .wb-field-deps');
  await page.selectOption('.wb-field[data-key="ocr_engine"] select', 'easyocr');
  await expect(deps).toBeVisible();
  await expect(deps.locator('.wb-dep-badge.missing')).toBeVisible();
  await page.selectOption('.wb-field[data-key="ocr_engine"] select', 'tesserocr');
  await expect(deps.locator('.wb-dep-badge.ok').first()).toBeVisible();
  await page.selectOption('.wb-field[data-key="ocr_engine"] select', 'auto');
  await expect(deps).toBeHidden();
});

test('运行展示生效参数；运行期间编辑只影响下一次运行；运行中翻页不串页', async ({ page }) => {
  await selectLocalPdf(page);
  await jumpToPage(page, 3);

  // 运行前修改配置（ocr_engine=tesserocr）。
  await page.selectOption('.wb-field[data-key="ocr_engine"] select', 'tesserocr');
  mock.setConvertDelay(1200);
  await page.click('#wb-run');
  await expect(page.locator('#wb-run-badge')).toHaveClass(/wb-run-running/);

  // 运行期间编辑（table_mode accurate）+ 翻页：均不影响本次运行。
  await page.selectOption('.wb-field[data-key="table_mode"] select', 'accurate');
  await jumpToPage(page, 5);
  const convertsMidRun = mock.convertCalls();

  await expect(page.locator('#wb-run-badge')).toHaveClass(/wb-run-succeeded/, { timeout: 20000 });
  await expect(page.locator('#wb-run-title')).toHaveText('第 3 页解析成功');
  // 运行中的翻页/编辑未触发新提交（运行开始时已提交 1 次，结束后仍是同一次）。
  expect(mock.convertCalls()).toBe(convertsMidRun);
  expect(mock.requests.filter((r) => r.kind === 'convert' && r.filename === 'page-5.pdf')).toHaveLength(0);

  // 未保存结果先显示（手动保存才持久化）。
  await expect(page.locator('#wb-unsaved-badge')).toBeVisible();
  await expect(page.locator('#wb-save-area')).toBeVisible();
  await expect(page.locator('#wb-save-area input')).toHaveValue(/^第3页 \d{2}:\d{2}:\d{2}$/);

  // 生效参数：本次运行固定的实际生效配置（运行期间的编辑不进入本次结果）。
  const effective = page.locator('#wb-effective');
  await expect(effective).toBeVisible();
  await expect(effective).toContainText('与默认值差异 1 项');
  await expect(effective).toContainText('ocr_engine=tesserocr');
  await expect(effective).not.toContainText('table_mode=accurate');
  const effectiveJson = JSON.parse(await page.locator('#wb-effective-json').textContent());
  expect(effectiveJson.ocr_engine).toBe('tesserocr');
  expect(effectiveJson.table_mode).toBe('fast'); // 运行中编辑只影响下一次

  // 运行期间的编辑留在配置面板：下一次运行使用新值。生效参数在运行完成时刷新，
  // 重试等待第二次运行的结果（避免匹配到上一次运行的徽标/生效参数）。
  await jumpToPage(page, 3);
  mock.setConvertDelay(0);
  await page.click('#wb-run');
  await expect(page.locator('#wb-effective-json')).toContainText('"table_mode": "accurate"', { timeout: 20000 });
  const nextEffective = JSON.parse(await page.locator('#wb-effective-json').textContent());
  expect(nextEffective.table_mode).toBe('accurate');
  expect(nextEffective.ocr_engine).toBe('tesserocr');
  const fields = mock.requests.filter((r) => r.kind === 'convert' && r.filename === 'page-3.pdf').pop().fields;
  expect(fields['table_mode']).toBe('accurate');
  expect(fields['ocr_engine']).toBe('tesserocr');
});
