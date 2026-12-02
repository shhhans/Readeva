import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
// 第 1 页：带布局数据的解析结果（区域树 + 行级文字单元 + Heron 原始区域）；
// 第 2 页：无布局数据的旧版解析结果（回退块列表 + 提示重新解析）；
// 第 3 页：带位置无效图片区域的降级布局（r8 无 bbox、r9 零尺寸 bbox → 占位降级）。
const LAYOUT_DOC = path.resolve('tests/fixtures/docling/layout-page.json');
const LEGACY_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const DEGRADED_DOC = path.resolve('tests/fixtures/docling/layout-degraded-page.json');
const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const TEST_KEY = 'test-minimax-key';

/**
 * Issue #35 区域树与双层定位（浏览器完整流程）。
 *
 * 覆盖验收：正文与表格行级文字单元、区域树（阅读顺序/简洁类别/置信度详情）、
 * furniture 默认折叠与展开定位、未归属文字垫后、原页区域框+文字框双层、
 * 命中文字优先与区域边框定位、悬浮仅高亮点击才滚动、缩放/翻页位置、
 * 缺失位置、重启恢复、旧解析可读提示、查词与翻译入口。
 */
test.describe.configure({ mode: 'serial' });

let mock;
let minimax;
let service;
let docId;
let dictDir;

const REGION_COUNT = 8; // r0..r7（含 furniture 页脚、低置信度被丢弃区域与无映射图片区域 r7）
const UNIT_COUNT = 14; // 13 个有归属单元（含图片区域 2 行图注）+ 1 个未归属单元
const BOXED_UNIT_COUNT = 13; // Beta（表格单元格）无 bbox 不渲染文字框

test.beforeAll(async () => {
  mock = await startMockDocling({ byPage: { 1: LAYOUT_DOC, 2: LEGACY_DOC, 3: DEGRADED_DOC } });
  minimax = await startMockMinimax();
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-tree-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_ECDICT_DIR: dictDir,
    },
  });
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  docId = (await res.json()).document.id;
  // 预解析第 1/2 页（浏览器内直接取回已完成结果，行为确定性不受调度影响）。
  for (const page of [1, 2]) {
    await fetch(`${service.base}/api/documents/${docId}/pages/${page}/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/${page}/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
  }
});

test.afterAll(async () => {
  await stopService(service);
  await mock.close();
  await minimax.close();
  fs.rmSync(dictDir, { recursive: true, force: true });
});

/** 在面板中双击目标词（定位词的矩形中心后双击，与词典用例同法）。 */
async function dblclickPanelWord(page, word) {
  const point = await page.evaluate((target) => {
    const root = document.querySelector('#parse-content');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent.indexOf(target);
      if (index >= 0) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + target.length);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
    }
    return null;
  }, word);
  expect(point, `面板中找不到目标词: ${word}`).not.toBeNull();
  await page.mouse.dblclick(point.x, point.y);
}

async function openReader(page) {
  await page.goto(`${service.base}/#/read/${docId}`);
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  // 第一个 .parse-region 在默认折叠的 furniture 组内（隐藏），等待可见的正文区域。
  await expect(page.locator('.parse-region:not(.parse-region-furniture)').first()).toBeVisible();
}

async function jumpToPage(page, number) {
  await page.fill('#page-input', String(number));
  await page.press('#page-input', 'Enter');
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', String(number));
}

/** 文字单元 id（按单元文本在区域内查找，避免硬编码 t 序号）。 */
async function unitIdByText(page, regionId, text) {
  return page
    .locator(`.parse-region[data-region-id="${regionId}"] .parse-text-unit`, { hasText: text })
    .first()
    .getAttribute('data-text-unit-id');
}

/** 覆盖框相对 canvas 的渲染坐标（CSS 像素）。 */
async function boxRect(page, selector) {
  return page.locator(selector).evaluate((el) => {
    const canvas = document.getElementById('pdf-canvas');
    const r = el.getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    return { left: r.left - c.left, top: r.top - c.top, width: r.width, height: r.height };
  });
}

/** 断言覆盖框渲染位置 ≈ bbox（PDF 点坐标，已换算为顶部原点）× 当前缩放。 */
async function expectBoxAt(page, selector, { l, t, r, b }, zoom) {
  const rect = await boxRect(page, selector);
  const tol = 2;
  expect(Math.abs(rect.left - l * zoom), `left@${zoom}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(rect.top - t * zoom), `top@${zoom}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(rect.width - (r - l) * zoom), `width@${zoom}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(rect.height - (b - t) * zoom), `height@${zoom}`).toBeLessThanOrEqual(tol);
}

test('区域树按阅读顺序组织：正文/表格逐行文字单元，置信度在详情，未归属垫后', async ({ page }) => {
  await openReader(page);

  // 区域节点数（含 furniture 页脚与低置信度被丢弃区域）+ 双层覆盖框数量。
  await expect(page.locator('.parse-region')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.page-region-box')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.parse-text-unit')).toHaveCount(UNIT_COUNT);
  await expect(page.locator('.page-text-box')).toHaveCount(BOXED_UNIT_COUNT);

  // furniture 层在最前且默认折叠；正文区域按 Docling 阅读顺序：
  // 标题 → 段落 ×2 → 表格 → 图片 →（低置信度被丢弃的原始预测垫后）。
  await expect(page.locator('.parse-furniture')).toHaveAttribute('data-collapsed', 'true');
  await expect(page.locator('.parse-furniture .layer-body')).toBeHidden();
  const bodyIds = await page
    .locator('.parse-region:not(.parse-region-furniture)')
    .evaluateAll((els) => els.map((el) => el.dataset.regionId));
  expect(bodyIds).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r6', 'r7']);

  // 区域节点显示简洁类别（不拼接全文）；标题/段落/表格/图片可辨认。
  await expect(page.locator('.parse-region[data-region-id="r0"] .region-label')).toHaveText('标题');
  await expect(page.locator('.parse-region[data-region-id="r3"] .region-label')).toHaveText('表格');
  await expect(page.locator('.parse-region[data-region-id="r4"] .region-label')).toHaveText('图片');
  // 区域头不含正文文字（文字只在行级单元里展示一次）。
  const r1Head = await page.locator('.parse-region[data-region-id="r1"] .region-head').textContent();
  expect(r1Head).not.toContain('The reader organizes');

  // 置信度等识别信息置于详情（默认收起，展开可见）。
  const r0 = page.locator('.parse-region[data-region-id="r0"]');
  await expect(r0.locator('.region-details')).toBeHidden();
  await expect(r0).toHaveAttribute('data-confidence', '0.98');
  await r0.locator('.region-info-button').click();
  await expect(r0.locator('.region-details')).toBeVisible();
  await expect(r0.locator('.region-details')).toContainText('title');
  await expect(r0.locator('.region-details')).toContainText('98.0%');
  await expect(r0.locator('.region-details')).toContainText('原始框');

  // 行级文字单元保留原始行边界（逐行展示，不合并段落）。
  const r1Units = page.locator('.parse-region[data-region-id="r1"] .parse-text-unit');
  await expect(r1Units).toHaveCount(2);
  await expect(r1Units.nth(0)).toHaveText(/The reader organizes extracted text into layout/);
  await expect(r1Units.nth(1)).toHaveText(/regions with line level units preserved\./);

  // 表格区域逐格展示底层文字（含列头），单元格自带 bbox；无 bbox 单元标记缺位置。
  const r3Units = page.locator('.parse-region[data-region-id="r3"] .parse-text-unit');
  await expect(r3Units).toHaveCount(4);
  await expect(r3Units.nth(0)).toHaveText('Header A');
  await expect(r3Units.nth(1)).toHaveText('Header B');
  await expect(r3Units.nth(2)).toHaveText('Alpha');
  await expect(r3Units.nth(3)).toHaveText('Beta');
  await expect(r3Units.nth(0)).toHaveAttribute('data-has-position', 'true');
  await expect(r3Units.nth(3)).toHaveAttribute('data-has-position', 'false');
  // 表格内部版面格子不重复出现（表格区域用 table_cells 作为文字单元）。
  await expect(page.locator('.parse-text-unit', { hasText: 'Header A Header B Alpha Beta' })).toHaveCount(0);

  // 图片区域的裁剪图与可展开图中文字由专属用例覆盖（下方）。
  const r4Image = page.locator('.parse-region[data-region-id="r4"] img');
  await expect(r4Image).toBeVisible();
  await expect(r4Image).toHaveJSProperty('naturalWidth', 8);

  // 未归属文字统一放在有归属内容之后（正文区域与 furniture 之后，无区域节点）。
  const unassigned = page.locator('.parse-unassigned');
  await expect(unassigned).toBeVisible();
  await expect(unassigned.locator('.parse-text-unit')).toHaveCount(1);
  await expect(unassigned.locator('.parse-text-unit').first()).toHaveText(
    /Stray text without any region assignment/,
  );
  // 未归属文字组是内容列表最后一个分组（其后的内容块仅限未归属区域映射的块）。
  const lastIsUnassigned = await page.evaluate(() =>
    document.getElementById('parse-blocks').lastElementChild.classList.contains('parse-unassigned'),
  );
  expect(lastIsUnassigned).toBe(true);

  // 全部块均有区域归属：不再重复渲染旧版块列表（文字只在单元中出现一次）。
  await expect(page.locator('.parse-block')).toHaveCount(0);
});

test('furniture 默认折叠，展开后可查看与定位（页脚区域与文字）', async ({ page }) => {
  await openReader(page);

  // 默认折叠：页脚区域与文字在 DOM 中存在但不可见。
  await expect(page.locator('.parse-furniture')).toHaveAttribute('data-collapsed', 'true');
  await expect(page.locator('.parse-furniture .parse-region')).toBeHidden();
  await expect(page.locator('.parse-furniture .parse-text-unit')).toBeHidden();
  await expect(page.locator('.parse-furniture .layer-body')).toBeHidden();

  // 展开：页脚区域（页脚类别）与行级文字可见。
  await page.locator('.parse-furniture .layer-toggle').click();
  await expect(page.locator('.parse-furniture')).toHaveAttribute('data-collapsed', 'false');
  await expect(page.locator('.parse-furniture .layer-body')).toBeVisible();
  const footerRegion = page.locator('.parse-furniture .parse-region[data-region-id="r5"]');
  await expect(footerRegion).toBeVisible();
  await expect(footerRegion.locator('.region-label')).toHaveText('页脚');
  await expect(footerRegion.locator('.parse-text-unit')).toHaveCount(1);
  await expect(footerRegion.locator('.parse-text-unit')).toContainText(
    'verify identity of furniture content',
  );

  // 展开后可定位：点击页脚文字单元 → 原页文字框选中并进入视口。
  const unitId = await unitIdByText(page, 'r5', 'verify identity');
  await footerRegion.locator('.parse-text-unit').first().click();
  const footerBox = page.locator(`.page-text-box[data-text-unit-id="${unitId}"]`);
  await expect(footerBox).toHaveClass(/active/);
  await expect(footerBox).toBeInViewport();
  await expect(page.locator(`.parse-text-unit[data-text-unit-id="${unitId}"]`)).toHaveClass(/active/);

  // 再次点击收起。
  await page.locator('.parse-furniture .layer-toggle').click();
  await expect(page.locator('.parse-furniture')).toHaveAttribute('data-collapsed', 'true');
  await expect(page.locator('.parse-furniture .layer-body')).toBeHidden();
});

test('furniture 折叠态：原页热区可悬浮显框，点击原页 furniture 框自动展开并定位', async ({ page }) => {
  await openReader(page);

  const footerUnitId = await unitIdByText(page, 'r5', 'verify identity');
  const footerUnitBox = page.locator(`.page-text-box[data-text-unit-id="${footerUnitId}"]`);

  // 折叠期间：原页页脚热区仍可悬浮显框（严格一对一：只显文字框），右侧保持折叠。
  await footerUnitBox.hover();
  await expect(footerUnitBox).toHaveClass(/hot/);
  await expect(page.locator('.page-region-box.hot')).toHaveCount(0);
  await expect(page.locator('.parse-furniture')).toHaveAttribute('data-collapsed', 'true');
  await page.hover('#reader-title');
  await expect(footerUnitBox).not.toHaveClass(/hot/);

  // 右侧先滚离顶部：点击原页 furniture 框必须是「先展开再滚动定位」，而非无效滚动。
  await page.locator('#parse-content').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });

  // 点击原页 furniture 文字框：自动展开 .parse-furniture（状态四件套同步），再选中定位。
  await footerUnitBox.click();
  const furniture = page.locator('.parse-furniture');
  await expect(furniture).toHaveAttribute('data-collapsed', 'false');
  await expect(furniture.locator('.layer-body')).toBeVisible();
  await expect(furniture.locator('.layer-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(furniture.locator('.layer-chevron')).toHaveText('▾');

  // 选中与滚动定位：原页文字框与右侧文字单元均带选中态，节点进入可视区。
  await expect(footerUnitBox).toHaveClass(/active/);
  const footerUnitNode = page.locator(`.parse-text-unit[data-text-unit-id="${footerUnitId}"]`);
  await expect(footerUnitNode).toHaveClass(/active/);
  await expect(footerUnitNode).toBeInViewport();
});

test('原页覆盖框默认透明无边框：无交互时不遮挡阅读', async ({ page }) => {
  await openReader(page);

  // 无任何悬浮/选中：区域框与文字框（与旧版块框一致）背景透明、无边框，阅读不被遮挡。
  const styles = await page.evaluate(() => {
    const pick = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        background: cs.backgroundColor,
        borderTopStyle: cs.borderTopStyle,
        borderTopWidth: cs.borderTopWidth,
      };
    };
    return { region: pick('.page-region-box'), text: pick('.page-text-box') };
  });
  expect(styles.region, '区域框存在').not.toBeNull();
  expect(styles.text, '文字框存在').not.toBeNull();
  for (const kind of ['region', 'text']) {
    expect(styles[kind].background, `${kind} 框背景透明`).toBe('rgba(0, 0, 0, 0)');
    expect(styles[kind].borderTopStyle, `${kind} 框无边框`).toBe('none');
    expect(styles[kind].borderTopWidth, `${kind} 框边框宽度为零`).toBe('0px');
  }

  // 默认无 hot/active 残留（隐藏、按需浮现的前提）。
  await expect(page.locator('.page-region-box.hot, .page-text-box.hot')).toHaveCount(0);
  await expect(page.locator('.page-region-box.active, .page-text-box.active')).toHaveCount(0);
});

test('原页双层框：命中文字优先，区域边框仍可定位区域整体，选中强化高亮', async ({ page }) => {
  await openReader(page);

  // 双层框数量（区域框蓝、文字框琥珀，类名与层级区分）。
  await expect(page.locator('.page-region-box')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.page-text-box')).toHaveCount(BOXED_UNIT_COUNT);

  // 严格一对一（悬浮）：悬浮文字单元只显文字框（琥珀实线浮现），不连带父区域框。
  const line1Id = await unitIdByText(page, 'r2', 'Clicking a text unit');
  const line1Box = page.locator(`.page-text-box[data-text-unit-id="${line1Id}"]`);
  await line1Box.hover();
  await expect(line1Box).toHaveClass(/hot/);
  await expect(page.locator('.page-region-box.hot')).toHaveCount(0);
  const hotText = await line1Box.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      background: cs.backgroundColor,
      borderStyle: cs.borderTopStyle,
      borderColor: cs.borderTopColor,
    };
  });
  expect(hotText.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(hotText.borderStyle).toBe('solid');
  expect(hotText.borderColor).toContain('217, 119, 6');
  await page.hover('#reader-title');
  await expect(line1Box).not.toHaveClass(/hot/);

  // 严格一对一（悬浮）：悬浮区域边框带只显区域框（蓝虚线浮现），不连带文字单元。
  const regionBox = page.locator('.page-region-box[data-region-id="r2"]');
  await regionBox.hover({ position: { x: 3, y: 3 } });
  await expect(regionBox).toHaveClass(/hot/);
  await expect(page.locator('.page-text-box.hot')).toHaveCount(0);
  await expect(page.locator('.parse-text-unit.hot')).toHaveCount(0);
  const hotRegion = await regionBox.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { borderStyle: cs.borderTopStyle, borderColor: cs.borderTopColor };
  });
  expect(hotRegion.borderStyle).toBe('dashed');
  expect(hotRegion.borderColor).toContain('37, 99, 235'); // 区域框蓝（悬浮显现）
  await page.hover('#reader-title');
  await expect(regionBox).not.toHaveClass(/hot/);

  // 重叠命中：点击段落文字框 → 命中文字（文字单元选中，区域节点不选中）。
  await line1Box.click();
  await expect(line1Box).toHaveClass(/active/);
  await expect(page.locator(`.parse-text-unit[data-text-unit-id="${line1Id}"]`)).toHaveClass(/active/);
  await expect(page.locator('.parse-region[data-region-id="r2"]')).not.toHaveClass(/active/);
  await expect(page.locator('.page-region-box.active')).toHaveCount(0);

  // 区域边框带（文字框未覆盖的顶部条带）点击 → 区域整体选中。
  const size = await regionBox.evaluate((el) => ({
    width: el.offsetWidth,
    height: el.offsetHeight,
  }));
  await regionBox.click({ position: { x: Math.round(size.width / 2), y: 3 } });
  await expect(regionBox).toHaveClass(/active/);
  const activeRegion = await regionBox.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { background: cs.backgroundColor, borderStyle: cs.borderTopStyle, borderWidth: cs.borderTopWidth };
  });
  expect(activeRegion.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(activeRegion.borderStyle).toBe('solid');
  expect(activeRegion.borderWidth).toBe('2px');
  await expect(page.locator('.parse-region[data-region-id="r2"]')).toHaveClass(/active/);
  // 选中态独占：上一个选中的文字单元被清除。
  await expect(page.locator(`.parse-text-unit[data-text-unit-id="${line1Id}"]`)).not.toHaveClass(/active/);
  await expect(line1Box).not.toHaveClass(/active/);

  // 右侧区域节点仍可定位区域整体（点击区域节点标签 → 区域框选中进入视口）。
  await page.locator('#parse-content').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.locator('.parse-region[data-region-id="r6"] .region-label').click();
  const droppedBox = page.locator('.page-region-box[data-region-id="r6"]');
  await expect(droppedBox).toHaveClass(/active/);
  await expect(droppedBox).toBeInViewport({ ratio: 0.5 });
});

test('悬浮仅高亮，点击才滚动另一侧至对应对象', async ({ page }) => {
  await openReader(page);
  // 缩小视口并放大：低置信度区域（页面中部偏下）落在可视区之外。
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.click('#zoom-in');
  await expect(page.locator('#viewer')).toHaveAttribute('data-zoom', '1.2');
  await page.locator('#viewer').evaluate((el) => {
    el.scrollTop = 0;
    el.scrollLeft = 0;
  });

  const droppedBox = page.locator('.page-region-box[data-region-id="r6"]');
  await expect(droppedBox).not.toBeInViewport();

  // 悬浮右侧区域节点：仅双向高亮（.hot），原页不滚动（视口外对象仍留在视口外）。
  await page.locator('.parse-region[data-region-id="r6"] .region-label').hover();
  await expect(droppedBox).toHaveClass(/hot/);
  await expect(page.locator('.parse-region[data-region-id="r6"]')).toHaveClass(/hot/);
  await expect(droppedBox).not.toBeInViewport();

  // 移开后高亮清除。
  await page.hover('#reader-title');
  await expect(droppedBox).not.toHaveClass(/hot/);
  await expect(page.locator('.parse-region[data-region-id="r6"]')).not.toHaveClass(/hot/);

  // 悬浮原页在视口内的覆盖框（区域边框带，文字框未覆盖处）：右侧对应节点高亮，右侧列表不滚动。
  const r0Box = page.locator('.page-region-box[data-region-id="r0"]');
  await expect(r0Box).toBeInViewport();
  const scrollTopBefore = await page.locator('#parse-content').evaluate((el) => el.scrollTop);
  // 文字层在区域层之上（命中文字优先）：区域框中心被文字框覆盖，悬浮取边框带。
  await r0Box.hover({ position: { x: 3, y: 3 } });
  await expect(r0Box).toHaveClass(/hot/);
  await expect(page.locator('.parse-region[data-region-id="r0"]')).toHaveClass(/hot/);
  const scrollTopAfter = await page.locator('#parse-content').evaluate((el) => el.scrollTop);
  expect(scrollTopAfter).toBe(scrollTopBefore);
  await page.hover('#reader-title');

  // 点击右侧区域节点：原页滚动定位（视口外对象进入视口）并保持选中。
  await page.locator('.parse-region[data-region-id="r6"] .region-label').click();
  await expect(droppedBox).toHaveClass(/active/);
  await expect(droppedBox).toBeInViewport({ ratio: 0.5 });

  // 点击原页覆盖框（边框带，避开文字层）：右侧滚动定位到对应区域节点（点击才滚动）。
  await page.locator('.page-region-box[data-region-id="r0"]').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('.parse-region[data-region-id="r0"]')).toHaveClass(/active/);
});

test('缩放后区域框（原始 bbox）与文字框（行 bbox）按当前缩放重算，BOTTOMLEFT 翻转正确', async ({ page }) => {
  await openReader(page);
  const zoomOf = async () => Number(await page.locator('#viewer').getAttribute('data-zoom'));

  // 任意起始缩放：区域框用 Heron 原始 bbox（与条目 prov 不同——后处理不覆盖原始框）；
  // 文字框用行级 bbox；BOTTOMLEFT 单元格按页面点高度翻转（t=536.89 → top=305，高 40）。
  const zoom1 = await zoomOf();
  await expectBoxAt(page, '.page-region-box[data-region-id="r1"]', { l: 52, t: 85, r: 545, b: 155 }, zoom1);
  const line1Id = await unitIdByText(page, 'r1', 'The reader organizes');
  await expectBoxAt(
    page,
    `.page-text-box[data-text-unit-id="${line1Id}"]`,
    { l: 56, t: 90, r: 540, b: 115 },
    zoom1,
  );
  const headerId = await unitIdByText(page, 'r3', 'Header A');
  await expectBoxAt(
    page,
    `.page-text-box[data-text-unit-id="${headerId}"]`,
    { l: 60, t: 305, r: 225, b: 345 },
    zoom1,
  );

  // 放大后：同一 bbox × 新缩放（覆盖层跟随渲染缩放重算）。
  await page.click('#zoom-in');
  await expect(page.locator('#viewer')).not.toHaveAttribute('data-zoom', String(zoom1));
  const zoom2 = await zoomOf();
  await expectBoxAt(page, '.page-region-box[data-region-id="r1"]', { l: 52, t: 85, r: 545, b: 155 }, zoom2);
  await expectBoxAt(
    page,
    `.page-text-box[data-text-unit-id="${line1Id}"]`,
    { l: 56, t: 90, r: 540, b: 115 },
    zoom2,
  );
  await expectBoxAt(
    page,
    `.page-text-box[data-text-unit-id="${headerId}"]`,
    { l: 60, t: 305, r: 225, b: 345 },
    zoom2,
  );

  // 缩放重建后框数量不变、悬浮继续可用。
  await expect(page.locator('.page-region-box')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.page-text-box')).toHaveCount(BOXED_UNIT_COUNT);
  await page.locator('.parse-region[data-region-id="r0"] .region-label').hover();
  await expect(page.locator('.page-region-box[data-region-id="r0"]')).toHaveClass(/hot/);
  await page.hover('#reader-title');
  await expect(page.locator('.page-region-box[data-region-id="r0"]')).not.toHaveClass(/hot/);
});

test('选中态持久保留：鼠标移开不消失；点击原页空白或 Escape 清除', async ({ page }) => {
  await openReader(page);

  // 点击文字框选中：鼠标移开（悬浮他处）后选中框仍显现（不随悬浮消失）。
  const line1Id = await unitIdByText(page, 'r2', 'Clicking a text unit');
  const line1Box = page.locator(`.page-text-box[data-text-unit-id="${line1Id}"]`);
  await line1Box.click();
  await expect(line1Box).toHaveClass(/active/);
  await page.hover('#reader-title');
  await expect(line1Box).toHaveClass(/active/);
  const activeBox = await line1Box.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      background: cs.backgroundColor,
      borderStyle: cs.borderTopStyle,
      borderColor: cs.borderTopColor,
    };
  });
  expect(activeBox.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(activeBox.borderStyle).toBe('solid');
  expect(activeBox.borderColor).toContain('180, 83, 9'); // 琥珀实线（#b45309，选中态强于悬浮态）

  // 点击 #viewer 空白处（画布上无覆盖框的区域）：清除选中态。
  await page.locator('#pdf-canvas').click({ position: { x: 10, y: 10 } });
  await expect(line1Box).not.toHaveClass(/active/);
  await expect(page.locator('.page-region-box.active, .page-text-box.active')).toHaveCount(0);
  await expect(page.locator('#parse-content .active')).toHaveCount(0);

  // Escape（正常阅读无弹层/工具条时）：清除选中态。
  const regionBox = page.locator('.page-region-box[data-region-id="r1"]');
  await regionBox.click({ position: { x: 3, y: 3 } });
  await expect(regionBox).toHaveClass(/active/);
  const activeRegion = await regionBox.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { background: cs.backgroundColor, borderStyle: cs.borderTopStyle, borderWidth: cs.borderTopWidth };
  });
  expect(activeRegion.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(activeRegion.borderStyle).toBe('solid');
  expect(activeRegion.borderWidth).toBe('2px');
  await page.keyboard.press('Escape');
  await expect(regionBox).not.toHaveClass(/active/);
  await expect(page.locator('.page-region-box.active, .page-text-box.active')).toHaveCount(0);
  await expect(page.locator('#parse-content .active')).toHaveCount(0);
});

test('Escape 与既有弹层/选词工具条不冲突：弹层打开时不清除选中态', async ({ page }) => {
  await openReader(page);

  const line1Id = await unitIdByText(page, 'r2', 'Clicking a text unit');
  const line1Box = page.locator(`.page-text-box[data-text-unit-id="${line1Id}"]`);
  await line1Box.click();
  await expect(line1Box).toHaveClass(/active/);

  // 选词工具条打开（右侧选中文本后浮现）：Escape 先由工具条消费（关闭工具条），
  // 选中态不被误清；工具条关闭后再次按 Escape 才清除选中态。
  await page.evaluate(() => {
    const unit = document.querySelector('.parse-region[data-region-id="r1"] .parse-text-unit .unit-text');
    const range = document.createRange();
    range.setStart(unit.firstChild, 0);
    range.setEnd(unit.firstChild, 8);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new PointerEvent('pointerup'));
  });
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#selection-toolbar')).toBeHidden();
  await expect(line1Box).toHaveClass(/active/);
  await page.keyboard.press('Escape');
  await expect(line1Box).not.toHaveClass(/active/);

  // 模态对话框打开：Escape 由对话框消费（对话框关闭），选中态不被误清。
  // （应用内 dialog 位于隐藏的书库视图；此处以等价的模态对话框验证 <dialog open> 守卫。）
  await line1Box.click();
  await expect(line1Box).toHaveClass(/active/);
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'guard-dialog';
    dialog.textContent = '守卫用模态弹层';
    document.body.append(dialog);
    dialog.showModal();
  });
  await expect(page.locator('#guard-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#guard-dialog')).toBeHidden();
  await expect(line1Box).toHaveClass(/active/);

  // 弹层全部关闭：按 Escape 清除选中态。
  await page.keyboard.press('Escape');
  await expect(line1Box).not.toHaveClass(/active/);
});

test('缺失位置：无 bbox 文字单元不渲染框，悬浮静默，主动定位有提示', async ({ page }) => {
  await openReader(page);

  // 表格单元格 Beta 无 bbox：单元照常展示，但无覆盖框。
  const betaUnit = page.locator('.parse-region[data-region-id="r3"] .parse-text-unit', {
    hasText: 'Beta',
  });
  const betaId = await betaUnit.getAttribute('data-text-unit-id');
  await expect(betaUnit).toHaveAttribute('data-has-position', 'false');
  await expect(page.locator(`.page-text-box[data-text-unit-id="${betaId}"]`)).toHaveCount(0);

  // 悬浮静默：无提示、无高亮。
  const toast = page.locator('#locate-toast');
  await betaUnit.hover();
  await expect(toast).toBeHidden();
  await expect(page.locator('.page-text-box.hot')).toHaveCount(0);
  await expect(betaUnit).not.toHaveClass(/hot/);

  // 主动定位：toast 提示，不打断阅读（状态保持已完成，无错误）。
  await betaUnit.click();
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('没有可用位置');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible();
  await expect(toast).toBeHidden({ timeout: 6000 });

  // 同区域有位置的其他单元不受影响。
  const headerId = await unitIdByText(page, 'r3', 'Header A');
  await page.locator(`.parse-text-unit[data-text-unit-id="${headerId}"]`).click();
  await expect(page.locator(`.page-text-box[data-text-unit-id="${headerId}"]`)).toHaveClass(/active/);
});

test('翻页到旧版解析成果：块列表可读并提示可重新解析，返回后恢复区域树', async ({ page }) => {
  await openReader(page);
  await jumpToPage(page, 2);
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });

  // 旧版解析（无布局数据）：回退块列表展示，提示可重新解析获得区域树。
  await expect(page.locator('.parse-legacy-hint')).toBeVisible();
  await expect(page.locator('.parse-legacy-hint')).toContainText('重新解析');
  await expect(page.locator('.parse-region')).toHaveCount(0);
  await expect(page.locator('.parse-block')).toHaveCount(3);
  // 旧版单层块框联动保持（2 个带 bbox 的块）；块框默认透明无边框。
  await expect(page.locator('.page-block-box')).toHaveCount(2);
  const blockBoxStyles = await page.locator('.page-block-box[data-block-id="b0"]').evaluate((el) => {
    const cs = getComputedStyle(el);
    return { background: cs.backgroundColor, borderTopStyle: cs.borderTopStyle };
  });
  expect(blockBoxStyles.background).toBe('rgba(0, 0, 0, 0)');
  expect(blockBoxStyles.borderTopStyle).toBe('none');
  await page.locator('#parse-content .parse-block[data-block-id="b0"]').click();
  await expect(page.locator('.page-block-box[data-block-id="b0"]')).toHaveClass(/active/);

  // 点击原页空白处清除选中态（与区域/文字框同一清除入口）。
  await page.locator('#pdf-canvas').click({ position: { x: 10, y: 10 } });
  await expect(page.locator('.page-block-box[data-block-id="b0"]')).not.toHaveClass(/active/);

  // 返回第 1 页：区域树恢复。
  await jumpToPage(page, 1);
  await expect(page.locator('.parse-region')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.parse-legacy-hint')).toHaveCount(0);
});

test('重启服务后区域树恢复，已完成页不重新解析', async ({ page }) => {
  await openReader(page);
  const before = await page.evaluate(async (id) => {
    const res = await fetch(`/api/documents/${id}/pages/1/parse/result`);
    const { parse } = await res.json();
    return { parseId: parse.parseId, updatedAt: parse.updatedAt };
  }, docId);

  // 重启前翻译一个区域（r1）：译文按解析身份+区域绑定自动保存。
  await page.locator('.parse-region[data-region-id="r1"] [data-translate-region-button]').click();
  await expect(page.locator('.block-translation').first()).toBeVisible({ timeout: 15000 });
  const cropBefore = await page
    .locator('.parse-region[data-region-id="r4"] img.parse-image')
    .getAttribute('src');
  // 服务端生成的裁剪（无映射图片块的区域 r7）同样随页记录持久。
  const generatedCropBefore = await page.evaluate(async (id) => {
    const res = await fetch(`/api/documents/${id}/pages/1/parse/result`);
    const { parse } = await res.json();
    return parse.layout.regions.find((r) => r.id === 'r7')?.crop?.uri ?? null;
  }, docId);
  expect(generatedCropBefore).toMatch(/^data:image\/png;base64,/);

  // 重启服务（同数据目录）：解析保存在服务端。
  await stopService(service);
  service = await startService({
    dataDir: service.dataDir,
    port: Number(service.port),
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_ECDICT_DIR: dictDir,
    },
  });

  const after = await page.evaluate(async (id) => {
    const res = await fetch(`/api/documents/${id}/pages/1/parse/result`);
    const { parse } = await res.json();
    return { parseId: parse.parseId, updatedAt: parse.updatedAt };
  }, docId);
  expect(after.parseId).toBe(before.parseId);
  expect(after.updatedAt).toBe(before.updatedAt); // completedAt 不变 = 未重新解析

  // 新会话重开（经书库触发完整重建，同 URL 纯 hash 导航不会重载页面）：
  // 区域树、裁剪图与区域译文完整恢复（布局/译文随页记录持久化）。
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  await expect(page.locator('.parse-region')).toHaveCount(REGION_COUNT);
  await expect(page.locator('.parse-text-unit')).toHaveCount(UNIT_COUNT);
  await expect(page.locator('.page-region-box')).toHaveCount(REGION_COUNT);
  const r3Units = page.locator('.parse-region[data-region-id="r3"] .parse-text-unit');
  await expect(r3Units.nth(0)).toHaveText('Header A');
  await expect(r3Units.nth(3)).toHaveText('Beta');
  // 裁剪资源随解析记录恢复（同源 data URI）。
  await expect(page.locator('.parse-region[data-region-id="r4"] img.parse-image')).toBeVisible();
  expect(await page.locator('.parse-region[data-region-id="r4"] img.parse-image').getAttribute('src')).toBe(
    cropBefore,
  );
  // 服务端生成的裁剪（r7）重启后逐字节恢复（不重新生成，落盘资源原样取回）。
  const generatedCropAfter = await page.evaluate(async (id) => {
    const res = await fetch(`/api/documents/${id}/pages/1/parse/result`);
    const { parse } = await res.json();
    return parse.layout.regions.find((r) => r.id === 'r7')?.crop?.uri ?? null;
  }, docId);
  expect(generatedCropAfter).toBe(generatedCropBefore);
  // 区域译文恢复（取回即标注复用，卡片仍在全部原文之后）。
  const restoredCard = page.locator('.block-translation[data-source-kind="region"]');
  await expect(restoredCard).toBeVisible({ timeout: 15000 });
  await expect(restoredCard.locator('.translation-source-tag')).toHaveText('区域');
  await expect(restoredCard.locator('.translation-reused')).toBeVisible();
  const restoredSibling = await page
    .locator('.parse-region[data-region-id="r1"]')
    .evaluate((el) => el.nextElementSibling?.classList.contains('block-translation'));
  expect(restoredSibling).toBe(true);
});

test('图片区域：原页裁剪图与可展开的图中文字（查词/双向定位）', async ({ page }) => {
  await openReader(page);
  const r4 = page.locator('.parse-region[data-region-id="r4"]');
  await expect(r4.locator('.region-label')).toHaveText('图片');

  // 原页裁剪图：解析资源（Docling 自原页渲染裁剪的 data URI）随图片区域展示。
  const crop = r4.locator('img.parse-image');
  await expect(crop).toBeVisible();
  await expect(crop).toHaveJSProperty('naturalWidth', 8);
  const src = await crop.getAttribute('src');
  expect(src?.startsWith('data:image/png;base64,')).toBe(true);

  // 图中文字默认折叠：行级单元在 DOM 中存在但不可见；原页图注覆盖框照常渲染。
  const section = r4.locator('.parse-layer[data-layer="image-text:r4"]');
  await expect(section).toHaveAttribute('data-collapsed', 'true');
  await expect(section.locator('.layer-body')).toBeHidden();
  await expect(section.locator('.parse-text-unit')).toHaveCount(2);
  const captionIds = await section
    .locator('.parse-text-unit')
    .evaluateAll((els) => els.map((el) => el.dataset.textUnitId));
  const captionBox = page.locator(`.page-text-box[data-text-unit-id="${captionIds[0]}"]`);
  await expect(captionBox).toHaveCount(1);

  // 展开后图中文字可见；点击图中文字单元 → 原页对应文字框选中（双向定位）。
  await section.locator('.layer-toggle').click();
  await expect(section).toHaveAttribute('data-collapsed', 'false');
  await expect(section.locator('.parse-text-unit').first()).toBeVisible();
  await section.locator('.parse-text-unit').first().click();
  await expect(captionBox).toHaveClass(/active/);
  await expect(section.locator('.parse-text-unit').first()).toHaveClass(/active/);

  // 查词：双击图中文字（词在 ECDICT 固定词典中）→ 工具条 → 命中卡片。
  await dblclickPanelWord(page, 'pressure');
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await page.locator('#dict-lookup-button').click();
  await expect(page.locator('#dict-card')).toBeVisible();
  await expect(page.locator('#dict-word')).toHaveText('pressure');

  // 原页图注覆盖框点击（图中文字已折叠回）→ 自动展开该层并定位（先展开再滚动）。
  await section.locator('.layer-toggle').click();
  await expect(section).toHaveAttribute('data-collapsed', 'true');
  await captionBox.click();
  await expect(section).toHaveAttribute('data-collapsed', 'false');
  await expect(section.locator('.parse-text-unit').first()).toHaveClass(/active/);

  // 区域头提供整个区域的翻译入口（图中文字可随区域一起翻译）。
  await expect(r4.locator('[data-translate-region-button]')).toBeVisible();
});

test('无映射图片区域（矢量图情形）：服务端生成原页裁剪并展示', async ({ page }) => {
  await openReader(page);
  const r7 = page.locator('.parse-region[data-region-id="r7"]');
  await expect(r7.locator('.region-label')).toHaveText('图片');

  // 无映射图片块：裁剪由服务端按区域原始框从单页 PDF 渲染生成（layout.region.crop）。
  const generated = r7.locator('img.parse-image');
  await expect(generated).toBeVisible();
  const src = await generated.getAttribute('src');
  expect(src?.startsWith('data:image/png;base64,')).toBe(true);
  // 裁剪边界 = 区域原始框 × 裁剪缩放 2.0：(545-425)×2 = 240，(480-400)×2 = 160。
  const size = await generated.evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight }));
  expect(Math.abs(size.w - 240)).toBeLessThanOrEqual(2);
  expect(Math.abs(size.h - 160)).toBeLessThanOrEqual(2);
  // 不显示占位降级（有效位置 + 资源可生成）。
  await expect(r7.locator('.parse-placeholder')).toHaveCount(0);
  // 区域框照常参与联动。
  await expect(page.locator('.page-region-box[data-region-id="r7"]')).toHaveCount(1);
});

test('图片区域降级占位：位置无效的区域不生成裁剪，占位提示且主流程不受阻断', async ({ page }) => {
  await openReader(page);
  await jumpToPage(page, 3);
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  // 等待可见的正文区域渲染完成（首个 DOM 区域在默认折叠的 furniture 组内，不可见）。
  await expect(page.locator('.parse-region[data-region-id="r0"]')).toBeVisible();

  // r8（无 bbox）：位置无效 → 不生成裁剪 → 占位降级「图片资源不可用」，无覆盖框。
  const r8 = page.locator('.parse-region[data-region-id="r8"]');
  await expect(r8.locator('.region-label')).toHaveText('图片');
  await expect(r8).toHaveAttribute('data-has-position', 'false');
  await expect(r8.locator('.parse-placeholder')).toBeVisible();
  await expect(r8.locator('.parse-placeholder')).toHaveText('（图片资源不可用）');
  await expect(r8.locator('img')).toHaveCount(0);
  await expect(page.locator('.page-region-box[data-region-id="r8"]')).toHaveCount(0);

  // r9（零尺寸 bbox）：同为位置无效（bbox 存在但退化），占位降级且无覆盖框。
  const r9 = page.locator('.parse-region[data-region-id="r9"]');
  await expect(r9.locator('.region-label')).toHaveText('图片');
  await expect(r9).toHaveAttribute('data-has-position', 'true');
  await expect(r9.locator('.parse-placeholder')).toBeVisible();
  await expect(r9.locator('img')).toHaveCount(0);
  await expect(page.locator('.page-region-box[data-region-id="r9"]')).toHaveCount(0);

  // 有效位置图片区域照常展示裁剪图；其余内容主流程不受阻断（定位/查词链路可用）。
  await expect(page.locator('.parse-region[data-region-id="r4"] img.parse-image')).toBeVisible();
  const unitId = await unitIdByText(page, 'r1', 'The reader organizes');
  await page.locator(`.parse-text-unit[data-text-unit-id="${unitId}"]`).click();
  await expect(page.locator(`.page-text-box[data-text-unit-id="${unitId}"]`)).toHaveClass(/active/);
  // 状态保持已完成，无错误。
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible();
});

test('区域翻译：整个区域翻译，译文位于全部原文之后，复用零新请求', async ({ page }) => {
  await openReader(page);

  // 区域头「翻译」→ 整个区域的译文卡片紧跟区域节点（全部原文之后自然排版）。
  await page.locator('.parse-region[data-region-id="r1"] [data-translate-region-button]').click();
  const card = page.locator('.block-translation').first();
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card).toContainText('MiniMax-M3.1-Flash');
  await expect(card.locator('.translation-source-tag')).toHaveText('区域');
  // 卡片紧跟区域节点（该区域的全部行级原文之后）。
  const siblingIsCard = await page
    .locator('.parse-region[data-region-id="r1"]')
    .evaluate((el) => el.nextElementSibling?.classList.contains('block-translation'));
  expect(siblingIsCard).toBe(true);
  // 原文预览保留行边界（两行以换行连接，完整文本 title 悬浮）。
  const preview = card.locator('.translation-source-preview');
  await expect(preview).toContainText('The reader organizes extracted text into layout');
  const previewTitle = await preview.getAttribute('title');
  expect(previewTitle).toBe(
    'The reader organizes extracted text into layout\nregions with line level units preserved.',
  );

  // 复用：再次点击同一区域按钮 → 不新增卡片（已有译文直接展开，零新增请求）。
  await page.locator('.parse-region[data-region-id="r1"] [data-translate-region-button]').click();
  await expect(page.locator('.block-translation')).toHaveCount(1);
  await expect(card.locator('.translation-reused')).toBeVisible();

  // 选文翻译：跨行选中两个文字单元中的文字 → 工具条「翻译」（既有能力保留）。
  const selected = await page.evaluate(() => {
    const units = [...document.querySelectorAll('.parse-region[data-region-id="r1"] .parse-text-unit')];
    const start = units[0].querySelector('.unit-text');
    const end = units[1].querySelector('.unit-text');
    if (!start || !end) return false;
    const range = document.createRange();
    range.setStart(start.firstChild, 0);
    range.setEnd(end.firstChild, Math.min(20, end.firstChild.textContent.length));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new PointerEvent('pointerup'));
    return Boolean(selection.toString().trim());
  });
  expect(selected).toBe(true);
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await page.locator('#translate-selection-button').click();
  const selectionCard = page.locator('.block-translation', { hasText: '选文' }).first();
  await expect(selectionCard).toBeVisible({ timeout: 15000 });
  // 选文译文排在区域译文之后（同一区域的卡片按来源顺序排列：区域在前）。
  const order = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.block-translation')];
    return cards.map((el) => el.dataset.sourceKind);
  });
  expect(order).toEqual(['region', 'selection']);

  // 查词：双击 furniture 页脚中的词条（展开后可查询）→ ECDICT 命中卡片（既有能力保留）。
  await page.locator('.parse-furniture .layer-toggle').click();
  await dblclickPanelWord(page, 'identity');
  await expect(page.locator('#selection-toolbar')).toBeVisible();
  await page.locator('#dict-lookup-button').click();
  await expect(page.locator('#dict-card')).toBeVisible();
  await expect(page.locator('#dict-word')).toHaveText('identity');
  await expect(page.locator('#dict-translation-text')).toContainText('身份');
});
