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
const TEST_KEY = 'test-word-notes-browser';

/**
 * Issue #56 浏览器完整操作验收：查看 → 保存 → 重开 → 删除闭环与保存失败重试。
 *
 * 覆盖：仅成功结果可保存（失败态/译文预览无保存入口）、保存块位于来源文字单元
 * 下方、重开文档恢复（锚点与内容一致）、逐块删除与重开不恢复、重复保存提示并
 * 定位已有块（保持原插入位置）、同文不同答案并存、删除不影响其他产物与查询缓存
 * （请求计数）、解析替换（同内容）后产物保留、暖砂默认配色（hover/选中/强调，
 * Issue #56 用户确认更新 #54 绿色系约束）。
 *
 * 固定词典 fixture + 可控 mock MiniMax（行为脚本/请求计数）+ 固定 mock Docling；
 * mock 证据不作为真实 LLM 质量证据。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let dictDir;

test.beforeAll(async () => {
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-notes-browser-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  minimax = await startMockMinimax({
    // LLM 解释请求（word-lookup 回退）的 user message 以 "Word:" 开头：返回确定性解释。
    translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
  });
  docling = await startMockDocling({
    byPage: { 1: LAYOUT_DOC, 2: LEGACY_DOC, 3: WORD_BOUNDARY_DOC, 4: LAYOUT_DOC },
  });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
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

test('保存闭环：查看 → 保存 → 块位于来源单元下方 → 重开恢复 → 删除 → 重开不恢复', async ({ page }) => {
  await openReader(page);
  // 未保存的预览不成为持久结果：查词成功但尚未保存时无产物块、服务端空集合。
  await clickWord(page, 'organizes');
  await expect(page.locator('#query-popover')).toBeVisible();
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  await expect(page.locator('#qp-save')).toBeVisible();
  await expect(page.locator('#qp-save')).toBeEnabled();
  expect(await pageNotes()).toEqual([]);
  await expect(page.locator('.word-note')).toHaveCount(0);

  // 保存：块出现在来源文字单元（'organizes' 所在单元）下方。
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'organizes');
  expect(anchorId).toBeTruthy();
  const noteIds = await notesAfterAnchor(page, anchorId);
  expect(noteIds).toHaveLength(1);
  const card = page.locator(`.word-note[data-note-id="${noteIds[0]}"]`);
  await expect(card.locator('.word-note-word')).toHaveText('organizes');
  await expect(card.locator('.word-note-source-tag')).toHaveText('AI');
  await expect(card.locator('.word-note-engine')).toHaveText('MiniMax-M3.1-Flash');
  await expect(card.locator('.word-note-text')).toContainText('【释】LLM explanation');
  const saved = await pageNotes();
  expect(saved).toHaveLength(1);
  expect(saved[0].id).toBe(noteIds[0]);
  expect(saved[0].anchorUnitId).toBe(anchorId);
  expect(saved[0].resultText).toContain('【释】LLM explanation');

  // 重开文档：块与来源关联恢复（相同锚点与内容）。
  await page.goto(`${service.base}/#/`);
  await expect(page.locator('#library-table')).toBeVisible();
  await openReader(page);
  await expect(page.locator('.word-note')).toHaveCount(1);
  const restoredIds = await notesAfterAnchor(page, anchorId);
  expect(restoredIds).toEqual(noteIds);
  await expect(page.locator(`.word-note[data-note-id="${noteIds[0]}"] .word-note-text`)).toContainText(
    '【释】LLM explanation',
  );

  // 逐块删除：就地移除；重开后已删块不恢复。
  await page.locator(`.word-note[data-note-id="${noteIds[0]}"] .word-note-delete`).click();
  await expect(page.locator('.word-note')).toHaveCount(0);
  expect(await pageNotes()).toEqual([]);
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  await expect(page.locator('.word-note')).toHaveCount(0);
});

test('词典结果保存与重复保存：定位已有块并保持原插入位置，仍只有一块', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3); // 'cabin' 位于词边界样例页
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('cabin');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'cabin');
  const noteIds = await notesAfterAnchor(page, anchorId);
  expect(noteIds).toHaveLength(1);
  const card = page.locator(`.word-note[data-note-id="${noteIds[0]}"]`);
  await expect(card.locator('.word-note-source-tag')).toHaveText('词典');
  await expect(card.locator('.word-note-engine')).toHaveCount(0); // 词典结果无引擎标注

  // 重复保存（缓存命中同一结果）：提示已保存过并定位已有块；块仍在原位置。
  await page.keyboard.press('Escape');
  await expect(page.locator('.word-note.is-located')).toHaveCount(0);
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('cabin'); // 会话缓存复用
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存过');
  await expect(page.locator('#qp-save-status')).toContainText('定位');
  await expect(page.locator('.word-note.is-located')).toHaveCount(1); // 定位高亮（临时）
  const afterIds = await notesAfterAnchor(page, anchorId);
  expect(afterIds).toEqual(noteIds); // 保持原插入位置
  expect(await pageNotes(3)).toHaveLength(1); // 同一集合内相同身份只有一块
  // 定位高亮为短暂状态：随后消失。
  await expect(page.locator('.word-note.is-located')).toHaveCount(0, { timeout: 4000 });
});

test('同文不同答案并存：重开后新解释保存为第二块，位于同锚点按保存顺序排列', async ({ page }) => {
  await openReader(page);
  // 保存第一个 LLM 解释（新会话缓存为空，真实请求）。
  await clickWord(page, 'organizes');
  await expect(page.locator('.qp-explanation')).toContainText('【释】LLM explanation');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'organizes');
  const firstIds = await notesAfterAnchor(page, anchorId);
  expect(firstIds).toHaveLength(1);

  // 重开文档（缓存生命周期结束）+ 注入不同答案：同文不同答案可并存。
  await page.goto(`${service.base}/#/`);
  await openReader(page);
  minimax.setBehavior([{ text: '【释】alternate explanation' }]);
  try {
    await clickWord(page, 'organizes');
    await expect(page.locator('.qp-explanation')).toContainText('【释】alternate explanation');
    await saveFromPopover(page);
    await expect(page.locator('#qp-save-status')).toContainText('已保存');
  } finally {
    minimax.setBehavior(null);
  }
  const ids = await notesAfterAnchor(page, anchorId);
  expect(ids).toHaveLength(2); // 两块并存于同一锚点
  expect(ids[0]).toBe(firstIds[0]); // 保存顺序保留
  expect(ids[1]).not.toBe(ids[0]);
  const serverNotes = await pageNotes(1);
  expect(serverNotes).toHaveLength(2); // organizes ×2（cabin 产物在第 3 页集合）
  const secondCard = page.locator(`.word-note[data-note-id="${ids[1]}"]`);
  await expect(secondCard.locator('.word-note-text')).toContainText('【释】alternate explanation');
});

test('仅成功结果可保存：查询失败无保存入口；选文预览提供保存译文入口且未保存不产生持久产物', async ({
  page,
}) => {
  await openReader(page);
  // 查询失败态：无保存入口。
  minimax.setBehavior([{ mode: 'failure', httpStatus: 500, message: 'mock upstream down' }]);
  try {
    await clickWord(page, 'preserved');
    await expect(page.locator('#qp-status')).toContainText('查词失败');
    await expect(page.locator('#qp-save')).toBeHidden();
  } finally {
    minimax.setBehavior(null);
  }
  await page.keyboard.press('Escape');

  // 选文翻译预览（Issue #57 起）：提供「保存译文」显式保存入口；未保存前仍不产生持久产物
  //（保存闭环由 selection-save.spec.js 全流程覆盖）。
  const before = await pageNotes();
  await dragWordTo(page, 'layout', 'regions');
  await expect(page.locator('#qp-result .translation-text')).toHaveText('【译】layout regions');
  await expect(page.locator('#qp-save')).toBeVisible();
  await expect(page.locator('#qp-save')).toHaveText('保存译文');
  await page.keyboard.press('Escape');
  expect(await pageNotes(1)).toEqual(before);
  await expect(page.locator('.word-note')).toHaveCount(2);
});

test('保存失败可重试：解析不可用 409 就地提示，恢复后重试成功', async ({ page }) => {
  await openReader(page);
  await clickWord(page, 'text', 0);
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  const callsBeforeSave = minimax.chatCalls();
  const parseIdBefore = (
    await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()
  ).parse.parseId;

  // 成功结果展示后解析记录被外部删除：保存请求被服务端真实 409 拒绝。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-1.json'), { force: true });
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('保存失败');
  await expect(page.locator('#qp-save')).toBeEnabled(); // 可重试
  // 失败零写入：产物文件仍为删除前的 2 条（GET 此时无解析身份可绑定，直接看落盘）。
  const recordBefore = JSON.parse(
    fs.readFileSync(path.join(service.dataDir, 'word-notes', docId, `${parseIdBefore}.json`), 'utf8'),
  );
  expect(Object.keys(recordBefore.notes)).toHaveLength(2);

  // 重新解析恢复（相同内容 → parseId 不变，既有产物保留）：重试保存成功。
  await page.locator('.parse-entry-reparse').click();
  // 等待服务端解析记录真实恢复（状态条目在删除期间仍显示旧的 succeeded，不能作准）。
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator('#query-popover')).toBeHidden();
  await expect(page.locator('.word-note')).toHaveCount(2); // 同内容替换不清空产物
  await clickWord(page, 'text', 0);
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsBeforeSave); // 会话缓存不受解析恢复影响（同 parseId 同键）
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const anchorId = await anchorIdOf(page, 'text', 0);
  // 'text' 首现于 t5（与 organizes 同单元）：该锚点下共 3 块（organizes ×2 + 本块）。
  const ids = await notesAfterAnchor(page, anchorId);
  expect(ids).toHaveLength(3);
  expect(await pageNotes(1)).toHaveLength(3);
});

test('暖砂默认配色：悬浮/来源 #F7F0DF、选中 #EAD7A5、强调 #8A6B30 同步呈现', async ({ page }) => {
  await openReader(page);
  // 悬浮底色（暖砂，替换 #54 原绿色系约束）。
  const rect = await wordRect(page, 'organizes');
  await page.mouse.move(rect.x, rect.y);
  const hovered = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#parse-content .q-word')].find(
      (node) => node.textContent === 'organizes',
    );
    return getComputedStyle(el).backgroundColor;
  });
  expect(hovered).toBe('rgb(247, 240, 223)'); // #F7F0DF
  await page.mouse.move(10, 10);

  // 选中底色（暖砂选中；移开鼠标排除悬浮态，悬浮色优先于选中色为既定交互）。
  await clickWord(page, 'organizes');
  await expect(page.locator('#query-popover')).toBeVisible();
  await page.mouse.move(10, 10);
  const selected = await page.evaluate(() => {
    const el = [...document.querySelectorAll('#parse-content .q-word')].find(
      (node) => node.textContent === 'organizes',
    );
    return getComputedStyle(el).backgroundColor;
  });
  expect(selected).toBe('rgb(234, 215, 165)'); // #EAD7A5

  // 浮层来源标签与保存入口使用强调色（#8A6B30）。
  const tagColor = await page.evaluate(() => {
    const el = document.querySelector('#qp-source');
    return el && !el.hidden ? getComputedStyle(el).color : null;
  });
  expect(tagColor).toBe('rgb(138, 107, 48)'); // #8A6B30
  await page.keyboard.press('Escape');

  // 保存产物定位高亮轮廓使用强调色（'cabin' 在第 3 页，产物已于前序用例保存）。
  await gotoPage(page, 3);
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('cabin');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存过');
  const located = await page.evaluate(() => {
    const el = document.querySelector('.word-note.is-located');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { style: cs.outlineStyle, color: cs.outlineColor };
  });
  expect(located?.style).toBe('solid');
  expect(located?.color).toBe('rgb(138, 107, 48)'); // #8A6B30
});

test('逐块删除不影响其他产物与查询缓存；删除产物后同查询可再次保存为新块', async ({ page }) => {
  await openReader(page);
  await gotoPage(page, 3);
  // 删除 cabin 块（第 3 页集合）：其他页产物保留。
  const cabinAnchor = await anchorIdOf(page, 'cabin');
  const cabinIds = await notesAfterAnchor(page, cabinAnchor);
  expect(cabinIds).toHaveLength(1);
  await page.locator(`.word-note[data-note-id="${cabinIds[0]}"] .word-note-delete`).click();
  await expect(page.locator(`.word-note[data-note-id="${cabinIds[0]}"]`)).toHaveCount(0);
  expect(await pageNotes(3)).toEqual([]);
  // 其他产物（第 1 页 organizes ×2、text）不受影响。
  expect(await pageNotes(1)).toHaveLength(3);

  // 查询缓存不受删除影响：同词重复查询零新请求（请求计数验证）。
  await clickWord(page, 'slip');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  const callsAfterFirst = minimax.chatCalls();
  await page.keyboard.press('Escape');
  await clickWord(page, 'slip');
  await expect(page.locator('.qp-explanation')).toContainText('【释】');
  expect(minimax.chatCalls()).toBe(callsAfterFirst); // 会话缓存命中

  // 已删除的 cabin 再次保存：服务端无既有产物 → 新块落盘（同内容身份）。
  await page.keyboard.press('Escape');
  await clickWord(page, 'cabin');
  await expect(page.locator('#query-popover .dict-word')).toHaveText('cabin');
  await saveFromPopover(page);
  await expect(page.locator('#qp-save-status')).toContainText('已保存');
  const ids = await notesAfterAnchor(page, cabinAnchor);
  expect(ids).toHaveLength(1);
  expect(ids[0]).toBe(cabinIds[0]); // 内容身份一致 → 同一产物身份
  expect(await pageNotes(3)).toHaveLength(1);
});
