import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const LAYOUT_DOC = path.resolve('tests/fixtures/docling/layout-page.json');
const LEGACY_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const WORD_BOUNDARY_DOC = path.resolve('tests/fixtures/docling/word-boundary-page.json');
const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const TEST_KEY = 'test-selection-save-browser';
/** page-3.json：旧版块列表（无 layout），含多容器列表/表格块（PR65 Fix1 用例）。 */
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');

/** default-page.json 第 1/2 段原文（旧版块列表用例的独立真源）。 */
const LEGACY_B1 = JSON.parse(fs.readFileSync(LEGACY_DOC, 'utf8')).texts[1].text;
const LEGACY_B2 = JSON.parse(fs.readFileSync(LEGACY_DOC, 'utf8')).texts[2].text;

/**
 * Issue #57 浏览器完整操作验收：选文译文显式保存与原文关联高亮。
 *
 * 覆盖：单元内/跨单元/跨区域及反向拖选的显式保存（块紧随正文顺序最后被选单元，
 * 不落内容列表末尾）、真实来源范围与锚点持久恢复（重开/重启）、悬停保存块仅高亮
 * 对应原文范围（暖砂 #F7F0DF）且移出结束临时关联、保存块普通选择复制、SHA 去重
 * （同文同结果定位已有块，原文或结果不同并存）、逐块删除与删除失败重试、保存失败
 * 重试、在途结果隔离、旧版块列表兼容与区域译文/双向联动回归。
 *
 * 固定词典 fixture + 可控 mock MiniMax（行为脚本/请求计数）+ 固定 mock Docling；
 * mock 证据不作为真实 LLM 或 Docling 质量证据。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let vocabMinimax;
let docId;
let dictDir;

test.beforeAll(async () => {
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-selection-save-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  minimax = await startMockMinimax({
    // LLM 解释请求（word-lookup 回退）的 user message 以 "Word:" 开头：返回确定性解释。
    translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
  });
  vocabMinimax = await startMockMinimax();
  docling = await startMockDocling({
    byPage: { 1: LAYOUT_DOC, 2: LEGACY_DOC, 3: WORD_BOUNDARY_DOC, 4: LAYOUT_DOC, 5: PAGE3_DOC },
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
  // 预解析全部 8 页：阅读期间无后台补全转换，行为脚本只被用例显式动作消耗。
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

const pageNotes = async (page = 1) => {
  const res = await fetch(`${service.base}/api/documents/${docId}/pages/${page}/word-notes`);
  return (await res.json()).notes;
};

async function openReader(page) {
  await page.goto(`${service.base}/#/read/${docId}`);
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', /\d+/);
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  const restored = await page.locator('#viewer').getAttribute('data-page');
  if (restored !== '1') {
    await page.fill('#page-input', '1');
    await page.press('#page-input', 'Enter');
    await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
  }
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

/** 目标词所在来源单元（文字单元或旧版块）的 id。 */
async function anchorIdOf(page, word, occurrence = 0) {
  return page.evaluate(
    ({ word, occurrence }) => {
      const words = [...document.querySelectorAll('#parse-content .q-word')].filter(
        (el) => el.textContent === word,
      );
      const unit = words[occurrence]?.closest('.parse-text-unit, .parse-block');
      return unit?.dataset.textUnitId ?? unit?.dataset.blockId ?? null;
    },
    { word, occurrence },
  );
}

/** 紧跟锚点单元之后的保存产物块 id 序列（插入位置的直接证据）。 */
async function notesAfterAnchor(page, anchorId) {
  return page.evaluate((anchorId) => {
    const anchor = document.querySelector(
      `.parse-text-unit[data-text-unit-id="${anchorId}"], .parse-block[data-block-id="${anchorId}"]`,
    );
    if (!anchor) return null;
    const ids = [];
    let sibling = anchor.nextElementSibling;
    while (sibling?.classList.contains('word-note')) {
      ids.push(sibling.dataset.noteId);
      sibling = sibling.nextElementSibling;
    }
    return ids;
  }, anchorId);
}

async function saveFromPopover(page) {
  await page.locator('#qp-save').click();
  await expect(page.locator('#qp-save-status')).toBeVisible();
}

/** 把指定来源单元/块滚到内容区中部（浮层未打开时滚动不影响状态；wordRect 随后取新坐标）。 */
async function scrollUnitToCenter(page, unitId) {
  await page.evaluate((unitId) => {
    const content = document.getElementById('parse-content');
    const unit = document.querySelector(
      `.parse-block[data-block-id="${unitId}"], .parse-text-unit[data-text-unit-id="${unitId}"]`,
    );
    const cr = content.getBoundingClientRect();
    const ur = unit.getBoundingClientRect();
    content.scrollTop += ur.top - cr.top - cr.height / 2;
  }, unitId);
}

/** 来源范围词高亮快照：返回每个词的 { text, unitId, linked }（linked = .q-linked-source）。 */
async function linkedWordsSnapshot(page) {
  return page.evaluate(() => {
    const out = [];
    for (const unit of document.querySelectorAll(
      '#parse-content .parse-text-unit, #parse-content .parse-block',
    )) {
      const unitId = unit.dataset.textUnitId ?? unit.dataset.blockId;
      for (const word of unit.querySelectorAll('.q-word')) {
        out.push({ text: word.textContent, unitId, linked: word.classList.contains('q-linked-source') });
      }
    }
    return out;
  });
}

test('单元内拖选保存译文：块紧随最后被选单元，服务端来源范围与锚点齐备', async ({ page }) => {
  await openReader(page);
  // 未保存的预览不产生持久产物。
  expect(await pageNotes()).toEqual([]);
  await dragWordTo(page, 'extracted', 'layout');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('#qp-kind')).toHaveText('译文');
  await expect(page.locator('#qp-source')).toHaveText('选文');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】extracted text into layout');
  // Issue #57：选文译文预览提供显式保存入口（按钮文案区分译文）。
  await expect(page.locator('#qp-save')).toBeVisible();
  await expect(page.locator('#qp-save')).toHaveText('保存译文');

  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'layout'); // 最后被选词 'layout' 所在单元 t5
  expect(anchorId).toBe('t5');
  const noteIds = await notesAfterAnchor(page, anchorId);
  expect(noteIds).toHaveLength(1);
  const card = page.locator(`.word-note[data-note-id="${noteIds[0]}"]`);
  await expect(card.locator('.word-note-label')).toHaveText('译文');
  await expect(card.locator('.word-note-source-tag')).toHaveText('选文');
  await expect(card.locator('.word-note-engine')).toHaveText('MiniMax-M3.1-Flash → 中文');
  await expect(card.locator('.word-note-text')).toContainText('【译】extracted text into layout');
  await expect(card.locator('.word-note-word')).toHaveText('extracted text into layout');

  const saved = await pageNotes();
  expect(saved).toHaveLength(1);
  expect(saved[0].id).toBe(noteIds[0]);
  expect(saved[0].kind).toBe('translation');
  expect(saved[0].sourceText).toBe('extracted text into layout');
  expect(saved[0].anchorUnitId).toBe('t5');
  // 范围按真实字符区间（fixture 文本 "The reader organizes extracted text into layout"）。
  expect(saved[0].sourceRanges).toEqual([{ unitId: 't5', textStart: 21, textEnd: 47 }]);
  expect(saved[0].targetLanguage).toBe('zh');
});

test('跨单元与跨区域拖选保存：块紧随正文顺序最后被选单元，不落内容列表末尾', async ({ page }) => {
  await openReader(page); // 每个用例全新 page：先重开文档（已保存产物从服务端恢复）
  expect(await notesAfterAnchor(page, 't5')).toHaveLength(1); // 用例 1 的产物恢复
  // 跨单元（同区域 r1：t5 → t6）。
  await dragWordTo(page, 'layout', 'regions');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】layout regions');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const t6 = await anchorIdOf(page, 'regions');
  expect(t6).toBe('t6');
  expect(await notesAfterAnchor(page, t6)).toHaveLength(1);

  // 跨区域（r1 → r2）：块紧随 t7（正文顺序最后被选单元），不在内容列表末尾。
  const before = minimax.chatCalls();
  await dragWordTo(page, 'preserved', 'Clicking');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  expect(minimax.chatCalls()).toBe(before + 1); // 释放恰一次上游调用
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const t7 = await anchorIdOf(page, 'Clicking');
  expect(t7).toBe('t7');
  const t7Ids = await notesAfterAnchor(page, t7);
  expect(t7Ids).toHaveLength(1);
  // 不落末尾：内容列表最后一个元素不是保存产物块。
  const lastIsNote = await page.evaluate(() =>
    document.getElementById('parse-blocks').lastElementChild.classList.contains('word-note'),
  );
  expect(lastIsNote).toBe(false);
  // 服务端：跨区域范围 = 两个真实单元区间（t6 尾词起点..行尾；t7 首词..词尾），锚点 t7。
  const saved = await pageNotes();
  const crossRegion = saved.find((n) => n.sourceText === 'preserved Clicking');
  expect(crossRegion.anchorUnitId).toBe('t7');
  expect(crossRegion.sourceRanges).toEqual([
    { unitId: 't6', textStart: 30, textEnd: 39 },
    { unitId: 't7', textStart: 0, textEnd: 8 },
  ]);
});

test('反向拖选保存：同文同结果命中同一产物并定位已有块（锚点保持正文顺序）', async ({ page }) => {
  await openReader(page);
  const beforeIds = await notesAfterAnchor(page, 't7');
  expect(beforeIds).toHaveLength(1); // 用例 2 已保存正向产物（服务端状态跨用例保留）
  const beforeCount = (await pageNotes()).length;
  // 反向拖选（r2 → r1）：新 page 会话缓存为空 → 一次上游调用；组合文本按正文顺序与正向一致。
  await dragWordTo(page, 'Clicking', 'preserved');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存过');
  await expect(page.locator('#qp-save-status')).toContainText('定位');
  await expect(page.locator('.word-note.is-located')).toHaveCount(1); // 定位已有块（临时强调）
  expect(await notesAfterAnchor(page, 't7')).toEqual(beforeIds); // 保持原插入位置
  expect(await pageNotes()).toHaveLength(beforeCount); // 同身份无新增块
  await expect(page.locator('.word-note.is-located')).toHaveCount(0, { timeout: 4000 });

  // 同页重复反向拖选：会话缓存命中零新增请求；再保存仍 duplicated 同一产物。
  await page.keyboard.press('Escape');
  const callsBefore = minimax.chatCalls();
  await dragWordTo(page, 'Clicking', 'preserved');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  expect(minimax.chatCalls()).toBe(callsBefore); // 会话缓存复用
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存过');
  expect(await notesAfterAnchor(page, 't7')).toEqual(beforeIds); // 保持原插入位置
  const saved = await pageNotes();
  expect(saved.filter((n) => n.sourceText === 'preserved Clicking')).toHaveLength(1);
  await expect(page.locator('.word-note.is-located')).toHaveCount(0, { timeout: 4000 });
});

test('悬停保存译文块：仅来源范围词暖砂关联高亮，移出结束关联并保持当前有效选区', async ({ page }) => {
  await openReader(page);
  await expect(page.locator('.word-note', { hasText: '【译】preserved Clicking' })).toBeVisible();
  // 先把目标词所在单元滚到内容区中部（浮层未打开时滚动不影响状态）：
  // 单击后浮层在词下方打开，保存块在上方可视范围内——悬停不再触发滚动
  //（内容滚动会关闭浮层并清除选区，那是 #55 既定行为，不属于本用例）。
  const card = page.locator('.word-note', { hasText: '【译】preserved Clicking' });
  await page.evaluate(() => {
    const content = document.getElementById('parse-content');
    const unit = document.querySelector('.parse-text-unit[data-text-unit-id="t9"]');
    const cr = content.getBoundingClientRect();
    const ur = unit.getBoundingClientRect();
    content.scrollTop += ur.top - cr.top - cr.height / 2;
  });

  // 建立一个当前有效选区（单击 'Hovering' → 查词浮层 + 选中高亮）。
  await page.mouse.move(10, 10);
  const hoverWord = await wordRect(page, 'Hovering');
  await page.mouse.click(hoverWord.x, hoverWord.y);
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('.q-word.q-selected')).toHaveCount(1);

  // 悬停「preserved Clicking」保存块：t6 尾词与 t7 首词亮起（暖砂 #F7F0DF），范围外词不亮。
  await card.hover();
  const snapshot = await linkedWordsSnapshot(page);
  const linked = snapshot.filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['t6:preserved', 't7:Clicking']);
  const hoverColor = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#parse-content .q-word')].find((n) =>
      n.classList.contains('q-linked-source'),
    );
    return el ? getComputedStyle(el).backgroundColor : null;
  });
  expect(hoverColor).toBe('rgb(247, 240, 223)'); // #F7F0DF（暖砂，Issue #56 用户确认更新原绿色系）

  // 当前有效选区在悬停期间保持（.q-selected 不被关联高亮清掉）。
  await expect(page.locator('.q-word.q-selected')).toHaveCount(1);

  // 移出保存块：临时关联结束；有效选区仍在。
  await page.mouse.move(10, 10);
  const afterLeave = await linkedWordsSnapshot(page);
  expect(afterLeave.filter((w) => w.linked)).toEqual([]);
  await expect(page.locator('.q-word.q-selected')).toHaveCount(1);
  const nativeSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(nativeSelection).toContain('Hovering');
});

test('保存块文字普通选择复制，不触发新的查询浮层', async ({ page }) => {
  await openReader(page);
  await expect(page.locator('.word-note', { hasText: '【译】preserved Clicking' })).toBeVisible();
  // 在保存块正文上拖选：文字可普通选择复制（不经过整词选择引擎）。
  const body = page.locator('.word-note', { hasText: '【译】preserved Clicking' }).locator('.word-note-text');
  const box = await body.boundingBox();
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const copied = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(copied).toContain('preserved Clicking');
  await expect(page.locator('#query-popover')).toBeHidden(); // 复制操作不触发查询
});

test('原文或结果不同可并存：重开后同锚点新译文保存为第二块，不同原文同结果并存', async ({ page }) => {
  // 每个用例全新 page：临时查询缓存生命周期已结束。注入不同译文：同原文不同结果并存。
  await openReader(page);
  const firstIds = await notesAfterAnchor(page, 't7');
  expect(firstIds).toHaveLength(1);
  minimax.setBehavior([{ text: '【译】alternate translation' }]);
  try {
    await dragWordTo(page, 'preserved', 'Clicking');
    await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】alternate translation');
    await saveFromPopover(page);
    await expect(page.locator('#qp-save-status')).toContainText('已保存');
  } finally {
    minimax.setBehavior(null);
  }
  const ids = await notesAfterAnchor(page, 't7');
  expect(ids).toHaveLength(2); // 同锚点两块并存，保存顺序保留
  expect(ids[0]).toBe(firstIds[0]);

  // 不同原文、相同结果：新身份并存（身份仅由原文+结果决定）。
  minimax.setBehavior([{ text: '【译】alternate translation' }]);
  try {
    await page.keyboard.press('Escape');
    // 将拖选目标滚入内容区中部后再计算坐标。
    await scrollUnitToCenter(page, 't8');
    await dragWordTo(page, 'Region', 'frames');
    await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】alternate translation');
    await saveFromPopover(page);
    await expect(page.locator('#qp-save-status')).toContainText('已保存');
  } finally {
    minimax.setBehavior(null);
  }
  const saved = await pageNotes();
  expect(saved.filter((n) => n.resultText === '【译】alternate translation')).toHaveLength(2);
  const t8Ids = await notesAfterAnchor(page, 't8');
  expect(t8Ids).toHaveLength(1); // 'Region frames'（t8）锚点下的新块
});

test('保存失败可重试：解析不可用 409 就地提示，恢复后重试成功', async ({ page }) => {
  await openReader(page);
  await page.mouse.move(10, 10);
  await clickWord(page, 'text', 0);
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  const callsBeforeSave = minimax.chatCalls();

  // 成功结果展示后解析记录被外部删除：保存请求被服务端真实 409 拒绝。
  const parseIdBefore = (
    await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()
  ).parse.parseId;
  const notesFile = path.join(service.dataDir, 'word-notes', docId, `${parseIdBefore}.json`);
  const beforeRaw = fs.readFileSync(notesFile, 'utf8');
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-1.json'), { force: true });
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('保存失败');
  await expect(page.locator('#qp-save')).toBeEnabled(); // 可重试
  // 失败零写入：产物落盘文件逐字节不变。
  expect(fs.readFileSync(notesFile, 'utf8')).toBe(beforeRaw);

  // 重新解析恢复（相同内容 → parseId 不变，既有产物保留）：重试保存成功。
  await page.locator('.parse-entry-reparse').click();
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('#query-popover')).toBeHidden(); // 浮层外按下即关闭
  await expect(page.locator('.word-note')).toHaveCount(5); // 同内容替换不清空产物
  await clickWord(page, 'text', 0);
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBeforeSave); // 会话缓存不受解析恢复影响（同 parseId 同键）
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  // 'text' 首现于 t5（与 extracted text into layout 译文同单元）：该锚点下两块并存。
  expect(await notesAfterAnchor(page, 't5')).toHaveLength(2);
  expect(await pageNotes()).toHaveLength(6);
});

test('删除失败可重试：409 就地提示且卡片保留，恢复后重试成功并重开不恢复', async ({ page }) => {
  await openReader(page);
  const targetId = (await notesAfterAnchor(page, 't7'))[0];
  expect(targetId).toBeTruthy();
  // 删除期间解析记录被外部删除：DELETE 409（解析不可用）→ 卡片保留、错误可识别。
  const parseIdBefore = (
    await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()
  ).parse.parseId;
  const notesFile = path.join(service.dataDir, 'word-notes', docId, `${parseIdBefore}.json`);
  const beforeRaw = fs.readFileSync(notesFile, 'utf8');
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-1.json'), { force: true });
  await page.locator(`.word-note[data-note-id="${targetId}"] .word-note-delete`).click();
  await expect(page.locator(`.word-note[data-note-id="${targetId}"] .word-note-error`)).toBeVisible();
  await expect(page.locator(`.word-note[data-note-id="${targetId}"] .word-note-delete`)).toBeEnabled();
  // 失败零写入：产物落盘文件逐字节不变（目标块仍在）。
  expect(fs.readFileSync(notesFile, 'utf8')).toBe(beforeRaw);

  // 恢复解析记录（相同内容重解析）→ 卡片仍在（本地视图保留）→ 重试删除成功。
  await page.locator('.parse-entry-reparse').click();
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator(`.word-note[data-note-id="${targetId}"]`)).toHaveCount(1);
  await page.locator(`.word-note[data-note-id="${targetId}"] .word-note-delete`).click();
  await expect(page.locator(`.word-note[data-note-id="${targetId}"]`)).toHaveCount(0);
  const saved = await pageNotes();
  expect(saved.map((n) => n.id)).not.toContain(targetId);

  // 重开文档：已删块不恢复；其他块保留。
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  const restored = await pageNotes();
  expect(restored.map((n) => n.id)).not.toContain(targetId);
  expect(restored).toHaveLength(5);
});

test('重启服务后恢复：锚点、来源范围与悬停关联高亮一致', async ({ page }) => {
  await openReader(page);
  const beforeIds = {
    t5: await notesAfterAnchor(page, 't5'),
    t7: await notesAfterAnchor(page, 't7'),
  };
  const beforeNotes = await pageNotes();
  await stopService(service);
  service = await startService({
    dataDir: service.dataDir,
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      READEVA_VOCABULARY_LLM_BASE_URL: `${vocabMinimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_ECDICT_DIR: dictDir,
    },
  });
  await page.goto(`${service.base}/#/read/${docId}`);
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('.word-note')).toHaveCount(beforeNotes.length);
  expect(await notesAfterAnchor(page, 't5')).toEqual(beforeIds.t5);
  expect(await notesAfterAnchor(page, 't7')).toEqual(beforeIds.t7);
  // 服务端真源：范围与锚点逐字段一致。
  const after = await pageNotes();
  expect(
    after.map((n) => ({ id: n.id, anchorUnitId: n.anchorUnitId, sourceRanges: n.sourceRanges })),
  ).toEqual(
    beforeNotes.map((n) => ({ id: n.id, anchorUnitId: n.anchorUnitId, sourceRanges: n.sourceRanges })),
  );
  // 悬停恢复后的译文块（test 8 删除了原块，t7 幸存的是 alternate 译文；来源范围与
  // 原块相同——同一拖选的产物）：来源范围关联高亮照常工作。
  const t7Note = (await pageNotes()).find((n) => n.anchorUnitId === 't7');
  expect(t7Note).toBeTruthy();
  const card = page.locator(`.word-note[data-note-id="${t7Note.id}"]`);
  await card.hover();
  const linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['t6:preserved', 't7:Clicking']);
  await page.mouse.move(10, 10);
});

test('旧版块列表：跨块拖选保存与来源范围高亮（旧解析成果兼容）', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 2);
  expect(await pageNotes(2)).toEqual([]);
  // b1 尾段 → b2 首词：跨块拖选，锚点 = 正文顺序最后被选块 b2。
  await dragWordTo(page, 'renaming', 'deliberately');
  await expect(page.locator('#query-popover')).toBeVisible();
  const expectedText = `${LEGACY_B1.slice(LEGACY_B1.indexOf('renaming'), LEGACY_B1.length - 1)} ${LEGACY_B2.slice(
    0,
    LEGACY_B2.indexOf('deliberately') + 'deliberately'.length,
  )}`;
  await expect(page.locator('#qp-result .translation-text')).toHaveText(`【译】${expectedText}`);
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'deliberately');
  expect(anchorId).toBe('b2');
  expect(await notesAfterAnchor(page, anchorId)).toHaveLength(1);
  const saved = await pageNotes(2);
  expect(saved[0].kind).toBe('translation');
  expect(saved[0].anchorUnitId).toBe('b2');
  expect(saved[0].sourceRanges[0].unitId).toBe('b1');
  expect(saved[0].sourceRanges[0].textStart).toBe(LEGACY_B1.indexOf('renaming'));
  expect(saved[0].sourceRanges[1].unitId).toBe('b2');
  expect(saved[0].sourceRanges[1].textStart).toBe(0);
  expect(saved[0].sourceRanges[1].textEnd).toBe(LEGACY_B2.indexOf('deliberately') + 'deliberately'.length);

  // 关闭浮层（不参与本用例断言）后悬停旧版块列表中的保存块：两个块内来源范围词高亮。
  await page.keyboard.press('Escape');
  await expect(page.locator('#query-popover')).toBeHidden();
  const card = page.locator('.word-note', { hasText: '【译】' }).first();
  await card.hover();
  const linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.filter((w) => w.unitId === 'b1').map((w) => w.text)).toContain('renaming');
  expect(linked.filter((w) => w.unitId === 'b2').map((w) => w.text)).toContain('deliberately');
  expect(linked.every((w) => w.unitId === 'b1' || w.unitId === 'b2')).toBe(true);
  await page.mouse.move(10, 10);
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);
});

test('在途结果隔离：慢预览关闭浮层后晚响应不重开、不产生持久产物', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 1);
  const notesBefore = await pageNotes();
  minimax.setDelay(600);
  try {
    await dragWordTo(page, 'Clicking', 'a'); // 新选文（未缓存）
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-status')).toContainText('翻译中');
    await expect(page.locator('#qp-save')).toBeHidden(); // 加载态无保存入口
    await page.keyboard.press('Escape');
    await expect(page.locator('#query-popover')).toBeHidden();
    await page.waitForTimeout(900); // 晚响应到达
    await expect(page.locator('#query-popover')).toBeHidden(); // 不重开浮层
    expect(await pageNotes()).toEqual(notesBefore); // 无自动保存
  } finally {
    minimax.setDelay(0);
  }
});

test('回归：区域译文、双向联动与查询缓存不受保存/删除影响', async ({ page }) => {
  await openReader(page);
  // 区域译文入口照常（既有契约）：r2 区域头翻译 → 卡片在该区域全部原文之后。
  await page.locator('.parse-region[data-region-id="r2"] [data-translate-region-button]').click();
  await expect(page.locator('.block-translation[data-source-kind="region"]')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.block-translation[data-source-kind="region"] .translation-text')).toContainText(
    '【译】',
  );
  const cardAfterRegion = await page.evaluate(
    () =>
      document
        .querySelector('.parse-region[data-region-id="r2"]')
        ?.nextElementSibling?.classList.contains('block-translation') ?? false,
  );
  expect(cardAfterRegion).toBe(true); // 卡片紧跟区域节点（全部原文之后）
  // 双向联动照常：点击文字单元 → 原页对应文字框选中。
  await page.locator('.parse-text-unit[data-text-unit-id="t8"]').click();
  await expect(page.locator('.page-text-box[data-text-unit-id="t8"]')).toHaveClass(/active/);
  // 查询缓存不受保存/删除影响：重开后首次拖选 +1，重复拖选命中缓存零新增。
  let callsBefore = minimax.chatCalls();
  await dragWordTo(page, 'layout', 'regions');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】layout regions');
  expect(minimax.chatCalls()).toBe(callsBefore + 1); // 重开后缓存已结束生命周期
  await page.keyboard.press('Escape');
  callsBefore = minimax.chatCalls();
  await dragWordTo(page, 'layout', 'regions');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】layout regions');
  expect(minimax.chatCalls()).toBe(callsBefore); // 会话缓存命中
  // 保存后的产物块与查询浮层并存；查询组合文本只含解析原文（拖选不混入结果块文字——
  // 由 mock 收到的翻译请求文本直接验证；原生复制沿用既有 #55 跨容器语义）。
  await dragWordTo(page, 'preserved', 'Clicking');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】preserved Clicking');
  expect(minimax.requests.at(-1).text).toBe('preserved Clicking'); // 组合文本不含产物块文字
  const detailText = await page.evaluate(() => window.getSelection().toString());
  expect(detailText).toContain('preserved');
  expect(detailText).toContain('Clicking');
});

test('删除悬停中的保存块：成功移除清理来源关联高亮，普通选区不受影响（PR65 Fix1 B1）', async ({ page }) => {
  await openReader(page);
  // 在另一张卡片正文内建立普通文字选区（不涉及整词选择引擎与查询浮层）。
  const selCard = page.locator('.word-note', { hasText: '【译】layout regions' });
  await expect(selCard).toBeVisible();
  const selBox = await selCard.locator('.word-note-text').boundingBox();
  await page.mouse.move(selBox.x + 4, selBox.y + selBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(selBox.x + 110, selBox.y + selBox.height / 2, { steps: 4 });
  await page.mouse.up();
  const selectionBefore = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selectionBefore.length).toBeGreaterThan(0);

  // 悬停 'Region frames' 卡片（t8 范围）→ 来源关联高亮亮起。
  const t8Note = (await pageNotes()).find((n) => n.anchorUnitId === 't8');
  expect(t8Note).toBeTruthy();
  const card = page.locator(`.word-note[data-note-id="${t8Note.id}"]`);
  await card.hover();
  const linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['t8:Region', 't8:frames']);

  // 点击该卡片「删除」：成功移除 → 来源临时关联高亮被清理（不残留）。
  await card.locator('.word-note-delete').click();
  await expect(card).toHaveCount(0);
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);
  // 有效选区不受删除清理影响（普通文字选区原样保留）。
  const selectionAfter = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selectionAfter).toBe(selectionBefore);
  // 服务端已删除（重开不恢复由既有用例覆盖，此处看服务端集合）。
  expect((await pageNotes()).map((n) => n.id)).not.toContain(t8Note.id);
});

test('删除失败（409）保留卡片与来源关联高亮；恢复后重试成功并清理（PR65 Fix1 B1）', async ({ page }) => {
  await openReader(page);
  const targetId = (await pageNotes()).find((n) => n.anchorUnitId === 't6')?.id;
  expect(targetId).toBeTruthy();
  const card = page.locator(`.word-note[data-note-id="${targetId}"]`);
  // 删除期间解析记录被外部删除：DELETE 409 → 卡片保留。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-1.json'), { force: true });
  await card.hover();
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked).length).toBeGreaterThan(0);
  await card.locator('.word-note-delete').click();
  await expect(card.locator('.word-note-error')).toBeVisible();
  await expect(card).toHaveCount(1);
  // 失败保留：卡片仍在且仍在悬停中 → 来源关联高亮不被清理。
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked).length).toBeGreaterThan(0);

  // 恢复解析记录（相同内容重解析）→ 重试删除成功 → 来源关联高亮清理。
  await page.locator('.parse-entry-reparse').click();
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(card).toHaveCount(1); // 同内容替换不清产物（重渲染后卡片重建）
  await card.hover(); // 重渲染后卡片为新元素：重新悬停建立关联
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked).length).toBeGreaterThan(0);
  await card.locator('.word-note-delete').click();
  await expect(card).toHaveCount(0);
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);
  expect((await pageNotes()).map((n) => n.id)).not.toContain(targetId);
});

test('旧版多容器块（列表/表格）：容器级来源范围、悬停准确高亮、正反向与重开恢复（PR65 Fix1 B2）', async ({
  page,
}) => {
  await openReader(page);
  await gotoPage(page, 5); // page-3.json：旧版块列表（无 layout），b2 列表 2 个 li、b3 表格 12 个 td/th
  expect(await pageNotes(5)).toEqual([]);

  // 在第 2 个 li 内拖选 'Verify the service' → 保存：范围容器级（b2.1），锚点仍为最后来源块。
  await scrollUnitToCenter(page, 'b2');
  await dragWordTo(page, 'Verify', 'service');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】Verify the service');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  expect(await anchorIdOf(page, 'Verify')).toBe('b2'); // 插入锚点 = 正文顺序最后来源块（不变）
  let saved = await pageNotes(5);
  expect(saved).toHaveLength(1);
  expect(saved[0].sourceRanges).toEqual([{ unitId: 'b2.1', textStart: 0, textEnd: 18 }]);
  await page.keyboard.press('Escape'); // 关闭浮层避免遮挡悬停
  // 悬停：只亮第 2 个 li 内被选词；第 1 个 li 的词（Check/cabin/pressure…）不亮。
  const li2Card = page.locator(`.word-note[data-note-id="${saved[0].id}"]`);
  await li2Card.hover();
  let linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['b2:Verify', 'b2:the', 'b2:service']);
  await page.mouse.move(10, 10);
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);

  // 表格第 2 行后列（r1,c2 容器序 5）内拖选 'Chapter 3' → 保存 → 范围容器级（b3.5）。
  await page.keyboard.press('Escape');
  await scrollUnitToCenter(page, 'b3');
  await dragWordTo(page, 'Chapter', '3', { fromOccurrence: 1 });
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】Chapter 3');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  saved = await pageNotes(5);
  expect(saved).toHaveLength(2);
  expect(saved[1].sourceRanges).toEqual([{ unitId: 'b3.5', textStart: 0, textEnd: 9 }]);
  await page.keyboard.press('Escape'); // 关闭浮层避免遮挡悬停
  const tdCard = page.locator(`.word-note[data-note-id="${saved[1].id}"]`);
  await tdCard.hover();
  linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['b3:Chapter', 'b3:3']);
  await page.mouse.move(10, 10);

  // 跨容器正向拖选（li1 → li2）：两段容器级范围；反向拖选同文本命中缓存零新请求。
  await scrollUnitToCenter(page, 'b2');
  const callsBefore = minimax.chatCalls();
  await dragWordTo(page, 'pressure', 'Verify');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】pressure indicator Verify');
  expect(minimax.chatCalls()).toBe(callsBefore + 1);
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  saved = await pageNotes(5);
  expect(saved).toHaveLength(3);
  expect(saved[2].sourceRanges).toEqual([
    { unitId: 'b2.0', textStart: 16, textEnd: 34 },
    { unitId: 'b2.1', textStart: 0, textEnd: 6 },
  ]);
  await page.keyboard.press('Escape'); // 关闭浮层避免遮挡悬停
  const crossCard = page.locator(`.word-note[data-note-id="${saved[2].id}"]`);
  await crossCard.hover();
  linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['b2:pressure', 'b2:indicator', 'b2:Verify']);
  await page.keyboard.press('Escape');
  const reverseCalls = minimax.chatCalls();
  await dragWordTo(page, 'Verify', 'pressure'); // 反向：组合文本按正文顺序一致
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】pressure indicator Verify');
  expect(minimax.chatCalls()).toBe(reverseCalls); // 会话缓存复用
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存过');
  expect(await pageNotes(5)).toHaveLength(3); // 同身份无新增块
  await expect(page.locator('.word-note.is-located')).toHaveCount(1);

  // 重开文档：容器级关联持久恢复，逐卡悬停各自准确高亮。
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  await gotoPage(page, 5);
  expect(await pageNotes(5)).toHaveLength(3);
  const restoredLi2 = page.locator(`.word-note[data-note-id="${saved[0].id}"]`);
  await restoredLi2.hover();
  linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['b2:Verify', 'b2:the', 'b2:service']);
  await page.mouse.move(10, 10);
  const restoredCross = page.locator(`.word-note[data-note-id="${saved[2].id}"]`);
  await restoredCross.hover();
  linked = (await linkedWordsSnapshot(page)).filter((w) => w.linked);
  expect(linked.map((w) => `${w.unitId}:${w.text}`)).toEqual(['b2:pressure', 'b2:indicator', 'b2:Verify']);
  await page.mouse.move(10, 10);
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);
});

test('解析替换批量移除悬停中的产物块：来源关联高亮随批量清理不残留（PR65 Fix1 B1）', async ({ page }) => {
  await openReader(page);
  // 前序用例已删除 t6/t8 卡片：悬停现存 t7 卡（preserved Clicking alternate）。
  const t7Note = (await pageNotes()).find((n) => n.anchorUnitId === 't7');
  expect(t7Note).toBeTruthy();
  const card = page.locator(`.word-note[data-note-id="${t7Note.id}"]`);
  await expect(card).toBeVisible();
  await card.hover();
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked).length).toBeGreaterThan(0);
  // 解析替换（不同内容 → 新 parseId）在替换完成前保持悬停（fetch 触发、不移动鼠标）。
  const oldParseId = (
    await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()
  ).parse.parseId;
  docling.setBehavior([{ mode: 'success', document: WORD_BOUNDARY_DOC }]);
  try {
    await page.evaluate(async (docIdValue) => {
      await fetch(`/api/documents/${docIdValue}/pages/1/reparse`, { method: 'POST' });
    }, docId);
    // 轮询新 parseId 生效（succeeded 状态在任务启动前即存在，不能作为完成信号）。
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`);
        if (!r.ok) return null;
        return (await r.json()).parse.parseId;
      })
      .not.toBe(oldParseId);
  } finally {
    docling.setBehavior(null);
  }
  // 面板感知替换（fetch 触发不经面板按钮，面板不自刷新）→ 内容重渲染；产物层
  // 批量移除路径（parseId 变化分支）同步清理关联高亮。替换后：无旧卡片、无残留。
  await gotoPage(page, 2);
  await gotoPage(page, 1);
  await expect(page.locator('.word-note')).toHaveCount(0); // 新 parseId 空集合
  expect((await linkedWordsSnapshot(page)).filter((w) => w.linked)).toEqual([]);
});
