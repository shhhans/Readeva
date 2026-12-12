import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
// 第 1 页：区域树布局（跨单元/跨区域拖选）；第 2 页：旧版块列表（块间拖选与单击查词）；
// 第 3 页：词边界样例（撇号/连字符/引号/逗号外围标点）。
const LAYOUT_DOC = path.resolve('tests/fixtures/docling/layout-page.json');
const LEGACY_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const WORD_BOUNDARY_DOC = path.resolve('tests/fixtures/docling/word-boundary-page.json');
const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const TEST_KEY = 'test-selection-key';

/**
 * Issue #55 浏览器完整操作验收（真实鼠标悬浮、单击、正反向跨单元/跨区域拖选）。
 *
 * 覆盖：暖砂悬浮/拖选预览/选中（Issue #56 暖砂默认配色）、词边界（撇号连字符保留、外围标点排除）、
 * 手抖阈值、释放只触发一次整体翻译、真实来源单元与锚点、选文复制、浮层靠近
 * 选区且受视口约束、长结果滚动、浮层内保持选区与结果复制、空白/Esc 关闭清除、
 * 新选择替换、词典命中、词典未收录/故障两条 LLM 回退、失败重试、会话缓存
 * （请求计数验证复用与重开失效）、关闭/切页/解析替换后晚响应隔离、临时查询
 * 不持久化、既有区域译文与联动能力回归。
 *
 * 固定词典 fixture + 可控 mock MiniMax（延迟/失败注入与请求记录）+ 固定 mock
 * Docling；mock 证据不作为真实 LLM 质量证据。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let vocabMinimax;
let docId;
let dictDir;

test.beforeAll(async () => {
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-selection-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  minimax = await startMockMinimax({
    // LLM 解释请求（word-lookup 回退）的 user message 以 "Word:" 开头：返回确定性解释。
    translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
  });
  vocabMinimax = await startMockMinimax();
  docling = await startMockDocling({
    byPage: { 1: LAYOUT_DOC, 2: LEGACY_DOC, 3: WORD_BOUNDARY_DOC, 4: LAYOUT_DOC },
  });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      READEVA_VOCABULARY_LLM_BASE_URL: `${vocabMinimax.base}/v1`,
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
  // 预解析全部 8 页：阅读期间无后台补全转换，行为脚本（延迟/失败/替换文档）
  // 只被用例显式动作消耗，断言确定性不受调度影响。
  for (const page of [1, 2, 3, 4, 5, 6, 7, 8]) {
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
  if (docling) await docling.close();
  if (minimax) await minimax.close();
  if (vocabMinimax) await vocabMinimax.close();
  fs.rmSync(dictDir, { recursive: true, force: true });
});

async function openReader(page) {
  await page.goto(`${service.base}/#/read/${docId}`);
  // 阅读位置服务端持久：重开可能恢复到上次页码，统一回到第 1 页（区域树）。
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', /\d+/);
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  const restored = await page.locator('#viewer').getAttribute('data-page');
  if (restored !== '1') await gotoPage(page, 1);
  await expect(page.locator('.parse-region[data-region-id="r1"]')).toBeVisible();
}

async function gotoPage(page, number) {
  await page.fill('#page-input', String(number));
  await page.press('#page-input', 'Enter');
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', String(number));
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
}

/** 目标词（第 occurrence 个同名词）的视口矩形与中心点。 */
async function wordRect(page, text, occurrence = 0) {
  return page.evaluate(
    ({ text, occurrence }) => {
      const words = [...document.querySelectorAll('#parse-content .q-word')].filter(
        (el) => el.textContent === text,
      );
      const el = words[occurrence];
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
      };
    },
    { text, occurrence },
  );
}

async function clickWord(page, text, occurrence = 0) {
  const rect = await wordRect(page, text, occurrence);
  expect(rect, `面板中找不到目标词: ${text}`).not.toBeNull();
  await page.mouse.click(rect.x, rect.y);
}

async function dragWordTo(page, fromText, toText, { fromOccurrence = 0, toOccurrence = 0 } = {}) {
  const from = await wordRect(page, fromText, fromOccurrence);
  const to = await wordRect(page, toText, toOccurrence);
  expect(from, `面板中找不到起点词: ${fromText}`).not.toBeNull();
  expect(to, `面板中找不到终点词: ${toText}`).not.toBeNull();
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

/** 记录选择引擎派发的查询事件 detail（面板根上的公开 DOM 事件）。 */
async function trackQueryEvents(page) {
  await page.evaluate(() => {
    window.__queryEvents = [];
    document
      .getElementById('parse-panel')
      .addEventListener('word-selection-query', (event) => window.__queryEvents.push(event.detail));
  });
}

test('悬浮单词暖砂预览，移开清除（Issue #56 暖砂默认配色：悬浮 #F7F0DF）', async ({ page }) => {
  await openReader(page);
  const rect = await wordRect(page, 'organizes');
  await page.mouse.move(rect.x, rect.y);
  const hovered = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#parse-content .q-word')].find(
      (node) => node.textContent === 'organizes',
    );
    return getComputedStyle(el).backgroundColor;
  });
  expect(hovered).toBe('rgb(247, 240, 223)'); // 暖砂（#F7F0DF，悬浮/来源关联底色）
  await page.hover('#reader-title');
  const cleared = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#parse-content .q-word')].find(
      (node) => node.textContent === 'organizes',
    );
    return getComputedStyle(el).backgroundColor;
  });
  expect(cleared).toBe('rgba(0, 0, 0, 0)');
});

test('单击整词查词典命中：浮层靠近选区且受视口约束，选区可复制', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  const callsBefore = minimax.chatCalls();
  const rect = await wordRect(page, 'cabin');
  await clickWord(page, 'cabin');

  const popover = page.locator('#query-popover');
  await expect(popover).toBeVisible();
  await expect(page.locator('#qp-kind')).toHaveText('查词');
  await expect(page.locator('#qp-source')).toHaveText('词典');
  await expect(page.locator('#qp-result .dict-word')).toHaveText('cabin');
  await expect(page.locator('#qp-result .dict-phonetic')).toHaveText("'kæbɪn");
  await expect(page.locator('#qp-result .dict-text').first()).toContainText('客舱');
  await expect(page.locator('#qp-footer')).toContainText('ECDICT');
  // 词典命中不调用 LLM。
  expect(minimax.chatCalls()).toBe(callsBefore);

  // 选中高亮 + 原生选区（选文可正常复制）。
  await expect(page.locator('.q-word.q-selected', { hasText: 'cabin' })).toHaveCount(1);
  const selectionText = await page.evaluate(() => window.getSelection().toString());
  expect(selectionText).toBe('cabin');

  // 浮层靠近释放词；空间不足时位于词上方或贴合视口。
  const box = await popover.boundingBox();
  expect(
    Math.min(
      Math.abs(box.y - (rect.bottom + 6)),
      Math.abs(box.y + box.height - (rect.top - 6)),
      Math.abs(box.y + box.height - (800 - 8)),
    ),
  ).toBeLessThanOrEqual(2);
  expect(box.x).toBeGreaterThanOrEqual(8);
  expect(box.x + box.width).toBeLessThanOrEqual(1280 - 8);
  expect(box.y + box.height).toBeLessThanOrEqual(800 - 8);
});

test('Esc 关闭浮层并清除选中高亮；空白点击同样关闭清除', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  await clickWord(page, 'identity');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('.q-word.q-selected')).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('#query-popover')).toBeHidden();
  await expect(page.locator('.q-word.q-selected')).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection().isCollapsed)).toBe(true);

  // 空白点击（状态条目，非解析原文文字）关闭浮层并清除。
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover')).toBeVisible();
  await page.locator('#parse-state').click();
  await expect(page.locator('#query-popover')).toBeHidden();
  await expect(page.locator('.q-word.q-selected')).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection().isCollapsed)).toBe(true);
});

test('词边界：撇号/连字符保留在单词内，外围引号逗号排除', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  await trackQueryEvents(page);

  // 词 span 结构：撇号/连字符词是单个 token；引号/逗号不属于任何词 span。
  const spans = await page.evaluate(() =>
    [...document.querySelectorAll('#parse-content .q-word')].map((el) => el.textContent),
  );
  for (const word of ["reader's", 'well-known', "don't", 'state-of-the-art', 'drag']) {
    expect(spans, `缺少整词 token: ${word}`).toContain(word);
  }
  expect(spans.some((word) => word.includes('"'))).toBe(false);
  expect(spans.some((word) => word.includes(','))).toBe(false);

  const callsBefore = minimax.chatCalls();
  // 单击撇号词：整词进入 LLM 解释（词典未收录），输入带所在句子上下文。
  await clickWord(page, "reader's");
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-source')).toHaveText('AI');
  await expect(page.locator('#qp-note')).toContainText("词典未收录「reader's」");
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  let request = minimax.requests.at(-1);
  expect(request.text).toContain("Word: reader's");
  expect(request.text).toContain('The reader\'s well-known "drag" handles');

  // 单击引号内的词：外围引号排除；单击逗号前的词：逗号排除。
  await clickWord(page, 'drag');
  await expect(page.locator('#qp-note')).toContainText('词典未收录「drag」');
  request = minimax.requests.at(-1);
  expect(request.text).toContain('Word: drag');
  await clickWord(page, 'slip');
  await expect(page.locator('#qp-note')).toContainText('词典未收录「slip」');
  request = minimax.requests.at(-1);
  expect(request.text).toContain('Word: slip');
});

test('轻微手抖（3px 位移）仍按单击查词，不触发翻译', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  const callsBefore = minimax.chatCalls();
  const rect = await wordRect(page, 'cabin');
  await page.mouse.move(rect.x, rect.y);
  await page.mouse.down();
  await page.mouse.move(rect.x + 3, rect.y + 1, { steps: 2 });
  await page.mouse.up();

  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-source')).toHaveText('词典'); // 词典命中 = 查词路径
  await expect(page.locator('#qp-result .dict-word')).toHaveText('cabin');
  expect(minimax.chatCalls()).toBe(callsBefore);
});

test('阈值内靠词缘手抖（释放落在相邻词内）：仍按单击只查起点词，不误判翻译', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  await trackQueryEvents(page);
  const callsBefore = minimax.chatCalls();

  // 与 Spec 审查夹具同法：临时缩小字号以放大「词间空隙 + 按下/释放边距 ≤ 5px 阈值」
  // 的可测窗口（被测语义与字号无关：阈值内释放到相邻词 → 仍按单击查起点词）。
  await page.addStyleTag({ content: '#parse-content .unit-text { font-size: 8px; }' });
  // 按住起点词 'handles' 右缘内 1.2px，释放落在相邻词 "don't" 左缘内 1.2px：
  // 位移 = 实际词间空隙 + 2.4px，必须 ≤ 5px 手抖阈值（前置条件显式断言）。
  const press = await page.evaluate(() => {
    const words = [...document.querySelectorAll('#parse-content .q-word')];
    const start = words.find((n) => n.textContent === 'handles');
    const next = words.find((n) => n.textContent === "don't");
    if (!start || !next) return null;
    const a = start.getBoundingClientRect();
    const b = next.getBoundingClientRect();
    const y = (a.top + a.bottom) / 2;
    return { pressX: a.right - 1.2, releaseX: b.left + 1.2, y, gap: b.left - a.right };
  });
  expect(press, '页面上找不到起点/相邻词对').not.toBeNull();
  const move = press.releaseX - press.pressX;
  expect(move, `词间空隙 ${press.gap.toFixed(2)}px + 2.4px 应 ≤ 5px 手抖阈值（前置）`).toBeLessThanOrEqual(5);
  await page.mouse.move(press.pressX, press.y);
  await page.mouse.down();
  await page.mouse.move(press.releaseX, press.y, { steps: 2 });
  await page.mouse.up();

  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-kind')).toHaveText('查词');
  const detail = await page.evaluate(() => window.__queryEvents.at(-1));
  expect(detail.kind).toBe('lookup');
  expect(detail.dragged).toBe(false);
  expect(detail.word).toBe('handles');
  // 只查起点词：LLM 收到的是单词解释请求，而不是相邻两词的翻译。
  // 查词请求异步到达 mock，轮询等待精确 +1（无调用则超时失败，严格性不变）。
  await expect.poll(() => minimax.chatCalls()).toBe(callsBefore + 1);
  expect(minimax.requests.at(-1).text).toContain('Word: handles');
});

test('跨单元拖选：释放只触发一次整体翻译，组合文本按真实来源还原', async ({ page }) => {
  await openReader(page);
  await trackQueryEvents(page);
  const callsBefore = minimax.chatCalls();

  // r1 两行文字单元：从行尾词拖到下一行行首词（正向、同区域跨单元）。
  await dragWordTo(page, 'layout', 'regions');
  const popover = page.locator('#query-popover');
  await expect(popover).toBeVisible();
  await expect(page.locator('#qp-kind')).toHaveText('译文');
  await expect(page.locator('#qp-source')).toHaveText('选文');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】layout regions');
  await expect(page.locator('#qp-result .translation-engine')).toHaveText('MiniMax-M3.1-Flash');
  await expect(page.locator('#qp-result .translation-target')).toHaveText('→ 中文');
  // 释放只触发一次整体翻译（一次上游调用）。
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  expect(minimax.requests.at(-1).text).toBe('layout regions');

  // 真实来源单元与最后被选单元锚点（跨单元不依赖单节点包含猜测；
  // 单元 id 按解析记录生成序：表格格 t0-t3，正文单元垫后）。
  const detail = await page.evaluate(() => window.__queryEvents.at(-1));
  expect(detail.kind).toBe('translate');
  expect(detail.text).toBe('layout regions');
  expect(detail.unitIds).toEqual(['t5', 't6']);
  expect(detail.anchorUnitId).toBe('t6');

  // 选文可正常复制（原生选区覆盖两个词；跨单元由浏览器按块插换行）。
  const copied = await page.evaluate(() => window.getSelection().toString());
  expect(copied).toContain('layout');
  expect(copied).toContain('regions');
  await expect(page.locator('.q-word.q-selected')).toHaveCount(2);

  // 临时查询不持久化：无译文卡片、服务端无新增译文。
  await expect(page.locator('.block-translation')).toHaveCount(0);
  const list = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)).json();
  expect(list.translations).toEqual([]);
});

test('正反向跨区域拖选：按正文顺序组合；反向同文本命中缓存零新请求', async ({ page }) => {
  await openReader(page);
  await trackQueryEvents(page);
  const callsBefore = minimax.chatCalls();

  // 正向：r1 行2 末词 → r2 行1 首词（跨区域）。
  await dragWordTo(page, 'preserved', 'Clicking');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  expect(minimax.requests.at(-1).text).toBe('preserved Clicking');
  const detail = await page.evaluate(() => window.__queryEvents.at(-1));
  expect(detail.unitIds).toEqual(['t6', 't7']);
  expect(detail.anchorUnitId).toBe('t7');

  // 反向：从 r2 行1 拖回 r1 行2 —— 同一组合文本，缓存命中零新增请求；
  // 浮层靠近反向释放位置（'preserved' 词下方）。
  await dragWordTo(page, 'Clicking', 'preserved');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  expect(minimax.chatCalls()).toBe(callsBefore + 1); // 缓存复用，零新增上游调用
  const rect = await wordRect(page, 'preserved');
  const box = await page.locator('#query-popover').boundingBox();
  expect(
    Math.min(
      Math.abs(box.y - (rect.bottom + 6)),
      Math.abs(box.y + box.height - (rect.top - 6)),
      Math.abs(box.y + box.height - (800 - 8)),
    ),
  ).toBeLessThanOrEqual(2);
});

test('长译文在浮层内滚动，浮层不超出可视区域', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  const longText = '长译文'.repeat(400);
  minimax.setBehavior([{ text: longText }]);
  try {
    await dragWordTo(page, 'cabin', 'identity');
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-result .translation-text')).toHaveText(longText);
    const scroll = await page.evaluate(() => {
      const body = document.getElementById('qp-body');
      return {
        scrollable: body.scrollHeight > body.clientHeight,
        overflow: getComputedStyle(body).overflowY,
      };
    });
    expect(scroll.scrollable).toBe(true);
    expect(scroll.overflow).toBe('auto');
    const box = await page.locator('#query-popover').boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(1280);
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  } finally {
    minimax.setBehavior(null);
  }
});

test('下半视口长结果：结果渲染后按实际高度重新钳制，浮层整体在视口内', async ({ page }) => {
  await openReader(page);
  // 把内容列表滚到底：未归属区末词落在视口下半部（距视口底不足 100px）——
  // 长结果渲染后若不按实际高度重新钳制就会大段溢出视口（Spec 审查 B2 实测场景）。
  const placed = await page.evaluate(() => {
    const content = document.getElementById('parse-content');
    content.scrollTop = content.scrollHeight;
    const el = [...document.querySelectorAll('#parse-content .q-word')].at(-1);
    if (!el) return null;
    return el.getBoundingClientRect().bottom;
  });
  expect(placed, '滚动后找不到末词').not.toBeNull();
  expect(placed, `末词应落在视口下半部（实测 bottom=${placed?.toFixed(0)}）`).toBeGreaterThanOrEqual(550);

  const longText = '长译文'.repeat(400);
  minimax.setBehavior([{ text: longText }]);
  try {
    await dragWordTo(page, 'any', 'assignment');
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-result .translation-text')).toHaveText(longText);
    const box = await page.locator('#query-popover').boundingBox();
    // 结果态按实际高度重新定位：浮层完整落在视口内（靠近选区且受可视区域约束）。
    expect(box.y).toBeGreaterThanOrEqual(8);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  } finally {
    minimax.setBehavior(null);
  }
});

test('进入浮层查看保持选区；结果文字可普通选择复制', async ({ page }) => {
  await openReader(page);
  await dragWordTo(page, 'layout', 'regions');
  await expect(page.locator('#query-popover')).toBeVisible();
  const selectionBefore = await page.evaluate(() => window.getSelection().toString());
  expect(selectionBefore).toContain('layout');
  expect(selectionBefore).toContain('regions');

  // 浮层头部按下（非结果文字区）：选区保持。
  await page.locator('#qp-kind').click();
  expect(await page.evaluate(() => window.getSelection().toString())).toBe(selectionBefore);
  await expect(page.locator('#query-popover')).toBeVisible();

  // 结果文字可普通选择复制（拖选译文文本产生新选区）。
  const resultBox = await page.locator('#qp-result .translation-text').boundingBox();
  await page.mouse.move(resultBox.x + 2, resultBox.y + resultBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resultBox.x + resultBox.width - 2, resultBox.y + resultBox.height / 2, { steps: 4 });
  await page.mouse.up();
  const resultSelection = await page.evaluate(() => window.getSelection().toString());
  expect(resultSelection).toContain('【译】');
  // 选区高亮仍在（选中高亮类不被结果选择破坏）。
  await expect(page.locator('.q-word.q-selected')).toHaveCount(2);
});

test('新选择替换浮层旧结果（复用同一浮层）', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('cabin');
  await clickWord(page, 'identity');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('identity');
  // 单浮层：不存在第二个浮层实例。
  expect(await page.locator('#query-popover').count()).toBe(1);
});

test('会话缓存：完整匹配复用（请求计数），不同句子上下文不误复用', async ({ page }) => {
  await openReader(page);
  const callsBefore = minimax.chatCalls();

  // 同词重复单击：第二次缓存命中零新请求。
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  await page.keyboard.press('Escape');
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);

  // 同词不同句子：正确区分上下文，各自请求（'text' 出现在 r1 与 r2 两个单元）。
  await page.keyboard.press('Escape');
  await clickWord(page, 'text', 0); // r1: "extracted text into layout"
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.requests.at(-1).text).toContain('The reader organizes extracted text into layout');
  await page.keyboard.press('Escape');
  await clickWord(page, 'text', 1); // r2: "Clicking a text unit locates…"
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.requests.at(-1).text).toContain('Clicking a text unit locates its text box');
  expect(minimax.chatCalls()).toBe(callsBefore + 3);

  // 回到第一次查询：上下文匹配命中缓存，零新请求。
  await page.keyboard.press('Escape');
  await clickWord(page, 'text', 0);
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 3);
});

test('失败与重试在同一浮层；失败不作成功缓存', async ({ page }) => {
  await openReader(page);
  const callsBefore = minimax.chatCalls();
  minimax.setBehavior([
    { mode: 'failure', httpStatus: 500, message: 'mock upstream down' },
    { mode: 'success' },
  ]);
  await clickWord(page, 'organizes');
  await expect(page.locator('#qp-status')).toContainText('查词失败');
  await expect(page.locator('#qp-status')).toContainText('mock upstream down');
  await expect(page.locator('#qp-retry')).toBeVisible();
  expect(minimax.chatCalls()).toBe(callsBefore + 1);

  // 重试成功：同一浮层内恢复结果。
  await page.locator('#qp-retry').click();
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  await expect(page.locator('#qp-retry')).toBeHidden();
  expect(minimax.chatCalls()).toBe(callsBefore + 2);

  // 成功后进入缓存：再次查询零新请求；换词仍真实请求。
  await page.keyboard.press('Escape');
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 2);
  await page.keyboard.press('Escape');
  await clickWord(page, 'preserved');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 3);
});

test('翻译失败提示与重试（503 未配置语义不混入 mock 证据）', async ({ page }) => {
  await openReader(page);
  minimax.setBehavior([{ mode: 'failure', httpStatus: 500, message: 'mock translate down' }]);
  try {
    await dragWordTo(page, 'borders', 'through'); // 反向小拖选：'through' → 'borders' 组合
    await expect(page.locator('#qp-status')).toContainText('翻译失败');
    await expect(page.locator('#qp-status')).toContainText('mock translate down');
    await expect(page.locator('#qp-retry')).toBeVisible();
  } finally {
    minimax.setBehavior(null);
  }
  await page.locator('#qp-retry').click();
  await expect(page.locator('#qp-result .translation-text')).toContainText('【译】');
});

test('关闭浮层后晚响应不重开浮层', async ({ page }) => {
  await openReader(page);
  const callsBefore = minimax.chatCalls();
  minimax.setDelay(700);
  try {
    await clickWord(page, 'Hovering'); // 词典未收录 → LLM 解释（慢）
    await expect(page.locator('#qp-status')).toContainText('查询中');
    await page.keyboard.press('Escape');
    await expect(page.locator('#query-popover')).toBeHidden();
    // 晚响应到达（约 0.7s 后）也不得重开浮层。
    await page.waitForTimeout(1500);
    await expect(page.locator('#query-popover')).toBeHidden();
    await expect(page.locator('.q-word.q-selected')).toHaveCount(0);
    expect(minimax.chatCalls()).toBe(callsBefore + 1);
  } finally {
    minimax.setDelay(0);
  }
});

test('切页后晚响应不污染新页浮层', async ({ page }) => {
  await openReader(page);
  minimax.setDelay(700);
  try {
    await clickWord(page, 'Hovering');
    await expect(page.locator('#qp-status')).toContainText('查询中');
    await gotoPage(page, 2);
    await expect(page.locator('#query-popover')).toBeHidden();
    await expect(page.locator('.parse-legacy-hint')).toBeVisible(); // 第 2 页旧版块列表
    await page.waitForTimeout(1500);
    await expect(page.locator('#query-popover')).toBeHidden();
  } finally {
    minimax.setDelay(0);
  }
});

test('重开文档后临时查询缓存失效（请求计数验证生命周期）', async ({ page }) => {
  await openReader(page);
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  const callsBeforeClose = minimax.chatCalls();

  // 经书库重开同一文档（完整 teardown/重建，同 URL hash 导航不会重载页面）。
  await page.goto(`${service.base}/#/`);
  await expect(page.locator('#library-table')).toBeVisible();
  await openReader(page);
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  // 缓存已随文档关闭结束生命周期：重开后重新请求一次。
  expect(minimax.chatCalls()).toBe(callsBeforeClose + 1);
});

test('解析不可用查词：浮层 409 明确提示 + 重试恢复（主流程不受阻断）', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 4); // 与后一用例共用的布局页；恢复后内容相同（parseId 不变）
  // 外部删除第 4 页解析记录（与 parse-inline-status.spec 同一既有手法：状态回到
  // 未开始），内容仍在屏上——此时查词请求被服务端真实 409（page parse is not
  // available，浮层降级路径的浏览器级覆盖，R1 Standards B2）。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-4.json'), { force: true });
  const callsBefore = minimax.chatCalls();
  await clickWord(page, 'Hovering');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-status')).toContainText('解析已更新');
  await expect(page.locator('#qp-status')).toContainText('重新选择后重试');
  await expect(page.locator('#qp-retry')).toBeVisible();
  expect(minimax.chatCalls()).toBe(callsBefore); // 409 不调用 LLM

  // 重新解析恢复解析成果（相同内容 → parseId 不变）。点击浮层外按钮会先关闭浮层
  //（预期的浮层交互）；解析恢复后重新选择即恢复正常查词（主流程不受阻断）。
  // 恢复等待以服务端真值为准：记录删除期间 UI 条目仍显示删除前遗留的陈旧
  // succeeded，不能作准（重解析完成前点击查词会再次 409，形成间歇性误报）；
  // GET parse 在记录缺失时只返回 idle，不会提前命中 succeeded。轮询到 succeeded
  // 后再核对 UI 状态条目同步翻转。
  await page.locator('.parse-entry-reparse').click();
  await expect
    .poll(
      async () => {
        const res = await fetch(`${service.base}/api/documents/${docId}/pages/4/parse`);
        return (await res.json()).status;
      },
      { timeout: 15000 },
    )
    .toBe('succeeded');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('#query-popover')).toBeHidden();
  await clickWord(page, 'Hovering');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
});

test('解析替换后：浮层关闭，晚响应不重开', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 4); // 第 4 页同为区域树布局；重解析替换不影响第 1 页的后续用例
  minimax.setDelay(700);
  try {
    await clickWord(page, 'Hovering');
    await expect(page.locator('#qp-status')).toContainText('查询中');
    // 重新解析（mock 下一次转换返回无布局数据文档 → 新 parseId）。
    docling.setBehavior([{ mode: 'success', document: LEGACY_DOC }]);
    await page.locator('.parse-entry-reparse').click();
    await expect(page.locator('.parse-legacy-hint')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#query-popover')).toBeHidden();
    await page.waitForTimeout(1500);
    await expect(page.locator('#query-popover')).toBeHidden();
  } finally {
    minimax.setDelay(0);
    docling.setBehavior(null);
  }
});

test('既有能力回归：临时查询零持久产物，区域/块译文契约与无痕缓存不受影响', async ({ page }) => {
  await openReader(page);
  // 区域译文（既有契约）：按钮翻译 → 持久保存卡片紧跟区域。
  await page.locator('.parse-region[data-region-id="r1"] [data-translate-region-button]').click();
  const regionCard = page.locator('.block-translation[data-source-kind="region"]');
  await expect(regionCard).toBeVisible({ timeout: 15000 });
  // 卡片壳层可见后正文仍会分步渲染（实测 ~90ms 内长高并推移下方内容）；
  // 等正文到位再取拖选坐标，避免布局沉降期测量出失效坐标。
  await expect(regionCard).toContainText('【译】');

  // 结果块与操作控件文字不混入拖选：跨区域拖选组合文本只含解析原文
  //（选择止于 “Region” 词尾，不带其后文字，也不含区域卡片/按钮文字）。
  await dragWordTo(page, 'preserved', 'Region', { toOccurrence: 0 });
  await expect(page.locator('#qp-result .translation-text')).toHaveText(
    '【译】preserved Clicking a text unit locates its text box on the original page Region',
  );

  // 全部临时查询零持久产物：服务端译文只有刚才的区域译文一条。
  const list = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)).json();
  expect(list.translations).toHaveLength(1);
  expect(list.translations[0].sourceKind).toBe('region');

  // 首版不维护查词历史：临时查询不写任何本地存储。
  const keys = await page.evaluate(() => Object.keys(window.localStorage));
  expect(keys.filter((key) => /dict|lookup|history|word|query|cache/i.test(key))).toEqual([]);

  // 双向联动保持：点击文字单元仍定位原页（选中态独占）。
  const unitId = await page
    .locator('.parse-region[data-region-id="r2"] .parse-text-unit', { hasText: 'Clicking a text unit' })
    .first()
    .getAttribute('data-text-unit-id');
  await page
    .locator(`.parse-text-unit[data-text-unit-id="${unitId}"] .q-word`, { hasText: 'Clicking' })
    .click();
  await expect(page.locator(`.page-text-box[data-text-unit-id="${unitId}"]`)).toHaveClass(/active/);

  // 重开文档：区域译文恢复（已有译文），临时查询结果不复活。
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  const restored = page.locator('.block-translation[data-source-kind="region"]');
  await expect(restored).toBeVisible({ timeout: 15000 });
  await expect(restored.locator('.translation-reused')).toHaveText('已有译文');
});

test('旧版块列表：单击查词与跨块拖选（组合文本精确、跳过控件文字）', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 2);
  const callsBefore = minimax.chatCalls();

  // 单击块内词典命中词 → 浮层查词。
  await clickWord(page, 'identity');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-source')).toHaveText('词典');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('identity');
  expect(minimax.chatCalls()).toBe(callsBefore);
  await page.keyboard.press('Escape');

  // 跨块拖选（b1 尾部词 → b2 首部词）：组合文本保留词间标点、不含按钮文字。
  await dragWordTo(page, 'document', 'provenance');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-result .translation-text')).toHaveText(
    `【译】document is stored per content identity, so renaming the file does not change its ` +
      `identity in the library This paragraph deliberately carries no provenance`,
  );
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  expect(minimax.requests.at(-1).text).toBe(
    'document is stored per content identity, so renaming the file does not change its ' +
      'identity in the library This paragraph deliberately carries no provenance',
  );
  // 原生选区跨块（浏览器按块插换行），复制可用。
  const selection = await page.evaluate(() => window.getSelection().toString());
  expect(selection).toContain('document is stored per content identity');
  expect(selection).toContain('This paragraph deliberately carries no provenance');
});

test('翻译服务未配置：浮层 503 明确提示 + 重试入口，词典命中主流程不受阻断', async ({ page }) => {
  // 独立服务：显式清空 MINIMAX_API_KEY（本机可能已设真实密钥）+ 固定词典 + mock Docling。
  const localDict = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-unconfigured-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: localDict, minEntries: 1 });
  const localDocling = await startMockDocling({ byPage: { 2: LEGACY_DOC } });
  const localService = await startService({
    env: {
      READEVA_DOCLING_URL: localDocling.base,
      READEVA_ECDICT_DIR: localDict,
      MINIMAX_API_KEY: '',
    },
  });
  try {
    const res = await fetch(`${localService.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    const localDocId = (await res.json()).document.id;
    await fetch(`${localService.base}/api/documents/${localDocId}/pages/2/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/2/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');

    await page.goto(`${localService.base}/#/read/${localDocId}`);
    await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({ timeout: 15000 });
    // 词典未收录 → 走 LLM 回退 → 未配置 503：浮层明确提示 + 重试入口。
    await clickWord(page, 'document');
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-status')).toContainText('翻译服务未配置');
    await expect(page.locator('#qp-status')).toContainText('MINIMAX_API_KEY');
    await expect(page.locator('#qp-retry')).toBeVisible();
    // 词典已准备且只是未收录：无词典故障说明。
    await expect(page.locator('#qp-note')).toBeHidden();

    // 主流程不受阻断：词典命中查词（不需要 LLM）照常可用。
    await page.keyboard.press('Escape');
    await clickWord(page, 'identity');
    await expect(page.locator('#query-popover .dict-word')).toHaveText('identity');
    await expect(page.locator('#qp-source')).toHaveText('词典');
  } finally {
    await stopService(localService);
    await localDocling.close();
    fs.rmSync(localDict, { recursive: true, force: true });
  }
});

test('翻译服务未配置且词典故障：503 提示保留词典故障说明', async ({ page }) => {
  // 独立服务：MINIMAX_API_KEY 清空 + 词典目录为空（数据未准备）——查词同时遭遇
  // 两类故障，浮层必须同时给出 503 主提示与词典故障说明（R1 Standards B2 附带）。
  const emptyDict = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-unprepared-'));
  const localDocling = await startMockDocling({ byPage: { 2: LEGACY_DOC } });
  const localService = await startService({
    env: {
      READEVA_DOCLING_URL: localDocling.base,
      READEVA_ECDICT_DIR: emptyDict,
      MINIMAX_API_KEY: '',
    },
  });
  try {
    const res = await fetch(`${localService.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    const localDocId = (await res.json()).document.id;
    await fetch(`${localService.base}/api/documents/${localDocId}/pages/2/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/2/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');

    await page.goto(`${localService.base}/#/read/${localDocId}`);
    await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({ timeout: 15000 });
    await clickWord(page, 'document');
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-status')).toContainText('翻译服务未配置');
    await expect(page.locator('#qp-retry')).toBeVisible();
    // 词典故障提示保留（不因 503 丢失）。
    await expect(page.locator('#qp-note')).toContainText('词典查询失败');
    await expect(page.locator('#qp-note')).toContainText('dictionary data not prepared');
  } finally {
    await stopService(localService);
    await localDocling.close();
    fs.rmSync(emptyDict, { recursive: true, force: true });
  }
});
