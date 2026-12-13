import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { createReaderHarness } from '../helpers/reader-harness.js';
import { makeParsedPage } from '../helpers/parsed-page-builder.js';

/**
 * Issue #85 浏览器级 E2E：个人词典页面（书库/阅读双入口 → 列表/搜索/详情/筛选/
 * 删除/返回原文/生命周期）。
 *
 * - 双入口：书库与阅读视图均有入口。
 * - 列表：按最近收录排列；搜索；收录资产 / 待匹配候选筛选。
 * - 详情：词典义项与来源（模拟标注）、积累的阅读原句与出处；定位有效时可返回
 *   原文（带页码与锚点）；定位失效给出明确状态，不误跳。
 * - 待匹配候选：尝试匹配（两阶段发现）→ 选定义项绑定转正（阅读语境迁移）。
 * - 删除收录项：两步确认，不影响来源词典与原文旁的已保存成果。
 * - 生命周期：重解析/删除文档后资产保留、失效定位正确；服务重启后恢复。
 *
 * 收录数据经服务端 API 预置（浏览闭环已在 vocabulary-browser.spec 以真实用户
 * 操作覆盖）；本 spec 聚焦页面行为与生命周期。LLM 用专用 mock（候选尝试匹配）。
 */
test.describe.configure({ mode: 'serial' });

const PAGE_1 = makeParsedPage({
  blocks: [
    { type: 'heading', text: 'Cabin operations notes' },
    {
      type: 'paragraph',
      text: 'He almost gave up halfway through the marathon, but the crowd kept cheering.',
    },
  ],
});

const PAGE_3 = makeParsedPage({
  blocks: [{ type: 'paragraph', text: 'Deadlines created pressure that nobody talked about openly.' }],
});

const MOCK_DICT = JSON.parse(fs.readFileSync(path.resolve('server/mock-dictionary.json'), 'utf8'));
const SOURCE_ID = MOCK_DICT.sources[0].id;

function vocabSteps(discovery, selection) {
  return [{ text: JSON.stringify(discovery) }, { text: JSON.stringify(selection) }];
}

let harness;
let docId;

/** 经服务端 API 收录一条资产（返回 asset）。 */
async function collectAsset({ entryId, senseId, sentence, page = 1, documentId }) {
  const parseId = await (
    await fetch(`${harness.base}/api/documents/${documentId}/pages/${page}/parse/result`)
  )
    .json()
    .then((j) => j.parse.parseId);
  const anchor = await (await fetch(`${harness.base}/api/documents/${documentId}/pages/${page}/parse/result`))
    .json()
    .then((j) => j.parse.blocks[0]?.id);
  const res = await fetch(`${harness.base}/api/vocabulary/collect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      senseRef: { sourceId: SOURCE_ID, entryId, senseId },
      sentence,
      reading: { documentId, page, parseId, anchorUnitId: anchor },
    }),
  });
  expect([200, 201]).toContain(res.status);
  return (await res.json()).asset;
}

async function openVocabularyFromLibrary(page) {
  await page.goto(`${harness.base}/#/`);
  await expect(page.locator('#view-library')).toBeVisible();
}

test.beforeAll(async () => {
  harness = createReaderHarness({
    pages: { 1: PAGE_1, 3: PAGE_3 },
    vocabLlm: {},
  });
  await harness.start();
  docId = harness.docId;
});

test.afterAll(async () => {
  await harness.close();
});

test('书库与阅读视图均有个人词典入口；初始为空态', async ({ page }) => {
  await openVocabularyFromLibrary(page);
  await page.locator('#library-vocabulary-button').click();
  await expect(page.locator('#view-vocabulary')).toBeVisible();
  await expect(page.locator('#vocab-source-badge')).toContainText('模拟');
  await expect(page.locator('#vocab-empty')).toBeVisible();
  // 阅读视图入口。
  await page.goto(`${harness.base}/#/read/${docId}`);
  await expect(page.locator('#viewer')).toHaveAttribute('data-page', /\d+/);
  await expect(page.locator('#reader-vocabulary-button')).toBeVisible();
  await page.locator('#reader-vocabulary-button').click();
  await expect(page.locator('#view-vocabulary')).toBeVisible();
  await page.locator('#vocab-back-button').click();
  await expect(page.locator('#view-library')).toBeVisible();
});

test.describe('列表、搜索与详情', () => {
  let assetGiveUp;
  let assetPressure;

  test.beforeAll(async () => {
    assetGiveUp = await collectAsset({
      entryId: 'give-up',
      senseId: 'give-up.1',
      sentence: 'He almost gave up halfway through the marathon, but the crowd kept cheering.',
      documentId: docId,
    });
    assetPressure = await collectAsset({
      entryId: 'pressure',
      senseId: 'pressure.2',
      sentence: 'Deadlines created pressure that nobody talked about openly.',
      page: 3,
      documentId: docId,
    });
  });

  test('列表按最近收录排列；卡片展示义项摘要、模拟来源与阅读记录数', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await expect(page.locator('#view-vocabulary')).toBeVisible();
    const cards = page.locator('.vocab-asset-card');
    await expect(cards).toHaveCount(2);
    // 最近收录在前（pressure 后收录）。
    await expect(cards.first()).toHaveAttribute('data-asset-id', assetPressure.id);
    await expect(cards.first()).toContainText('心理压力');
    await expect(cards.first()).toContainText('模拟词典');
    await expect(cards.nth(1)).toContainText('放弃');
  });

  test('列表加载失败提示且不显示旧结果，恢复后可搜索', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await expect(page.locator('.vocab-asset-card')).toHaveCount(2);
    await page.route('**/api/vocabulary/assets?*', (route) =>
      route.fulfill({ status: 500, json: { error: 'unavailable' } }),
    );
    await page.locator('#vocab-search').fill('marathon');
    await expect(page.locator('#vocab-status')).toContainText('加载个人词典失败');
    await expect(page.locator('.vocab-asset-card')).toHaveCount(0);
    await page.unroute('**/api/vocabulary/assets?*');
    await page.locator('#vocab-search').fill('pressure');
    await expect(page.locator('.vocab-asset-card')).toHaveCount(1);
  });
  test('搜索命中词条/释义/原句', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await expect(page.locator('.vocab-asset-card')).toHaveCount(2);
    await page.locator('#vocab-search').fill('marathon');
    await expect(page.locator('.vocab-asset-card')).toHaveCount(1);
    await expect(page.locator('.vocab-asset-card').first()).toHaveAttribute('data-asset-id', assetGiveUp.id);
    await page.locator('#vocab-search').fill('心理压力');
    await expect(page.locator('.vocab-asset-card')).toHaveCount(1);
    await expect(page.locator('.vocab-asset-card').first()).toHaveAttribute(
      'data-asset-id',
      assetPressure.id,
    );
    await page.locator('#vocab-search').fill('zzz-none');
    await expect(page.locator('#vocab-empty')).toBeVisible();
    await page.locator('#vocab-search').fill('');
    await expect(page.locator('.vocab-asset-card')).toHaveCount(2);
  });

  test('详情：义项与来源（模拟标注）、阅读原句与出处；定位有效时可返回原文并定位锚点', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await page.locator(`.vocab-asset-card[data-asset-id="${assetGiveUp.id}"] .vocab-open-detail`).click();
    const detail = page.locator('.vocab-detail');
    await expect(detail).toBeVisible();
    await expect(detail.locator('.vocab-detail-head')).toHaveText('give up');
    await expect(detail.locator('.vocab-detail-source')).toContainText('模拟数据');
    await expect(detail.locator('.vocab-detail-definition')).toContainText('stop trying');
    const reading = detail.locator('.vocab-reading').first();
    await expect(reading.locator('.vocab-reading-sentence')).toContainText('marathon');
    await expect(reading.locator('.vocab-reading-meta')).toContainText('第 1 页');
    // 返回原文：导航到原文档与页码并高亮锚点（可靠确认的位置才定位）。
    await reading.locator('.vocab-locate').click();
    await expect(page.locator('#view-reader')).toBeVisible();
    await expect(page.locator('.anchor-flash').first()).toBeVisible();
    await expect(page.locator('#viewer')).toHaveAttribute('data-page', '1');
    // 原文旁的解析内容正常（锚点存在）。
    await expect(
      page.locator('#parse-content .parse-block, #parse-content .parse-text-unit').first(),
    ).toBeVisible();
  });

  test('定位失效：原页重新解析后详情明确标注失效且不提供返回原文；资产与原句快照保留', async ({ page }) => {
    // 直接改写页解析记录的 parseId（模拟重新解析替换后的新解析身份）。
    const recordFile = path.join(harness.service.dataDir, 'parses', docId, 'page-1.json');
    const original = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    fs.writeFileSync(recordFile, JSON.stringify({ ...original, parseId: 'replaced-parse-id' }, null, 2));
    try {
      await openVocabularyFromLibrary(page);
      await page.locator('#library-vocabulary-button').click();
      await page.locator(`.vocab-asset-card[data-asset-id="${assetGiveUp.id}"] .vocab-open-detail`).click();
      const detail = page.locator('.vocab-detail');
      await expect(detail).toBeVisible();
      const reading = detail.locator('.vocab-reading').first();
      // 资产与原句快照保留。
      await expect(reading.locator('.vocab-reading-sentence')).toContainText('marathon');
      // 失效状态明确；不提供返回原文入口（不误跳）。
      await expect(reading.locator('.vocab-location-invalid')).toContainText('定位失效');
      await expect(reading.locator('.vocab-locate')).toHaveCount(0);
    } finally {
      fs.writeFileSync(recordFile, JSON.stringify(original, null, 2));
    }
  });

  test('删除收录项：两步确认后移除；原文旁已保存产物不受影响', async ({ page }) => {
    // 先保存一条既有产物作为对照。
    const parseId = await (await fetch(`${harness.base}/api/documents/${docId}/pages/1/parse/result`))
      .json()
      .then((j) => j.parse.parseId);
    const noteRes = await fetch(`${harness.base}/api/documents/${docId}/pages/1/word-notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parseId,
        sourceText: 'cabin',
        resultText: '客舱；小木屋',
        kind: 'dictionary',
        anchorUnitId: 'b0',
        sourceRanges: [],
      }),
    });
    expect([200, 201]).toContain(noteRes.status);
    const { note } = await noteRes.json();

    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    const card = page.locator(`.vocab-asset-card[data-asset-id="${assetPressure.id}"]`);
    const del = card.locator('.vocab-delete');
    // 第一步：按钮变为确认删除。
    await del.click();
    await expect(del).toHaveText('确认删除');
    // 失败保留卡片和可重试入口。
    await page.route('**/api/vocabulary/assets/*', (route) =>
      route.fulfill({ status: 500, json: { error: 'unavailable' } }),
    );
    await del.click();
    await expect(page.locator('#vocab-status')).toContainText('删除失败');
    await expect(card).toBeVisible();
    await expect(del).toBeEnabled();
    await page.unroute('**/api/vocabulary/assets/*');
    await del.click();
    await expect(page.locator(`.vocab-asset-card[data-asset-id="${assetPressure.id}"]`)).toHaveCount(0);
    const assets = await harness.fetchVocabAssets();
    expect(assets.some((a) => a.id === assetPressure.id)).toBe(false);
    // 原文旁的已保存产物不受影响。
    const notes = await (await fetch(`${harness.base}/api/documents/${docId}/pages/1/word-notes`)).json();
    expect(notes.notes.some((n) => n.id === note.id)).toBe(true);
  });
});

test.describe('待匹配候选：筛选、尝试匹配与绑定转正', () => {
  let candidateId;

  test.beforeAll(async () => {
    const parseId = await (await fetch(`${harness.base}/api/documents/${docId}/pages/3/parse/result`))
      .json()
      .then((j) => j.parse.parseId);
    const anchor = await (await fetch(`${harness.base}/api/documents/${docId}/pages/3/parse/result`))
      .json()
      .then((j) => j.parse.blocks[0]?.id);
    const res = await fetch(`${harness.base}/api/vocabulary/candidates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expression: 'serendipity',
        sentence: 'Deadlines created pressure that nobody talked about openly.',
        reading: { documentId: docId, page: 3, parseId, anchorUnitId: anchor },
      }),
    });
    expect([200, 201]).toContain(res.status);
    candidateId = (await res.json()).candidate.id;
  });

  test('待匹配候选筛选展示保留的表达与语境', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await page.locator('#vocab-filter-candidates').click();
    const card = page.locator(`.vocab-candidate-card[data-candidate-id="${candidateId}"]`);
    await expect(card).toBeVisible();
    await expect(card.locator('.vocab-expression')).toHaveText('serendipity');
    await expect(card).toContainText('待匹配');
    await expect(card).toContainText('Deadlines created pressure');
  });

  test('尝试匹配（两阶段发现）→ 选定义项绑定转正：候选转已绑定，资产新增且语境迁移', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'pressure', form: 'pressure' }] },
        { selections: [{ expression: 'pressure', senseId: 'pressure.1' }] },
      ),
    );
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await page.locator('#vocab-filter-candidates').click();
    const card = page.locator(`.vocab-candidate-card[data-candidate-id="${candidateId}"]`);
    await card.locator('.vocab-match-toggle').click();
    const panel = card.locator('.vocab-match-panel');
    await expect(panel).toBeVisible();
    const bindBtn = panel.locator('.vocab-sense[data-sense-id="pressure.1"] .vocab-bind');
    await expect(bindBtn).toBeVisible();
    await expect(panel.locator('.vocab-recommended-chip')).toContainText('推荐');
    await page.route('**/api/vocabulary/candidates/*/bind', (route) =>
      route.fulfill({ status: 500, json: { error: 'unavailable' } }),
    );
    await bindBtn.click();
    await expect(panel.locator('.vocab-error-text')).toContainText('绑定失败');
    await expect(bindBtn).toBeEnabled();
    await page.unroute('**/api/vocabulary/candidates/*/bind');
    await bindBtn.click();
    // 绑定后刷新：候选进入「已绑定」分组。
    const boundCard = page.locator(`.vocab-candidate-card[data-candidate-id="${candidateId}"]`);
    await expect(boundCard).toContainText('已绑定');
    // 资产列表新增 pressure.1，候选阅读语境迁移（原句快照在资产里）。
    const assets = await harness.fetchVocabAssets();
    const bound = assets.find((a) => a.senseId === 'pressure.1');
    expect(bound).toBeTruthy();
    const detail = await (await fetch(`${harness.base}/api/vocabulary/assets/${bound.id}`)).json();
    expect(detail.asset.readings.some((r) => r.sentence.includes('Deadlines created pressure'))).toBe(true);
  });

  test('a new reading after binding remains visible as pending', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps({ expressions: [{ expression: 'serendipity', form: 'pressure' }] }, { selections: [] }),
    );
    await harness.openReader(page, { to: 3 });
    await harness.clickWord(page, 'pressure');
    await expect(page.locator('.vocab-missing .vocab-keep')).toBeVisible();
    await page.locator('.vocab-missing .vocab-keep').click();
    await expect(page.locator('.vocab-missing .vocab-keep-status')).toBeVisible();
    await page.locator('#reader-vocabulary-button').click();
    await page.locator('#vocab-filter-candidates').click();
    const cards = page.locator('.vocab-candidate-card').filter({ hasText: 'serendipity' });
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({ hasText: '\u5f85\u5339\u914d' })).toHaveCount(1);
  });

  test('candidate matching includes its seed when discovery returns another expression', async ({ page }) => {
    const parsed = await (await fetch(`${harness.base}/api/documents/${docId}/pages/3/parse/result`)).json();
    const response = await fetch(`${harness.base}/api/vocabulary/candidates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expression: 'cabin',
        sentence: 'The cabin crew prepared for landing.',
        reading: {
          documentId: docId,
          page: 3,
          parseId: parsed.parse.parseId,
          anchorUnitId: parsed.parse.blocks[0].id,
        },
      }),
    });
    const candidate = (await response.json()).candidate;
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'cabin crew', form: 'cabin crew' }] },
        { selections: [{ expression: 'cabin', senseId: 'cabin.2' }] },
      ),
    );
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await page.locator('#vocab-filter-candidates').click();
    const card = page.locator(`.vocab-candidate-card[data-candidate-id="${candidate.id}"]`);
    await card.locator('.vocab-match-toggle').click();
    await expect(card.locator('.vocab-sense[data-sense-id="cabin.2"] .vocab-bind')).toBeVisible();
    await card.locator('.vocab-sense[data-sense-id="cabin.1"] .vocab-bind').click();
    await expect(card).toContainText('已绑定');
  });

  test('删除候选', async ({ page }) => {
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    await page.locator('#vocab-filter-candidates').click();
    const card = page.locator(`.vocab-candidate-card[data-candidate-id="${candidateId}"]`);
    const del = card.locator('.vocab-delete');
    await del.click();
    await del.click();
    await expect(card).toHaveCount(0);
    expect((await harness.fetchVocabCandidates()).some((c) => c.id === candidateId)).toBe(false);
  });
});

test.describe('删除文档与服务重启后的生命周期', () => {
  test('删除文档后资产保留：失效定位明确标注；重启服务后资产与详情恢复', async ({ page }) => {
    // 独立文档承载删除场景。
    const importRes = await fetch(`${harness.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-page-lifecycle.pdf' },
      body: fs.readFileSync(path.resolve('tests/fixtures/sample-b.pdf')),
    });
    const doomedDocId = (await importRes.json()).document.id;
    await fetch(`${harness.base}/api/documents/${doomedDocId}/pages/1/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${harness.base}/api/documents/${doomedDocId}/pages/1/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
    const asset = await collectAsset({
      entryId: 'identity',
      senseId: 'identity.1',
      sentence: 'The forged papers questioned his identity at once.',
      documentId: doomedDocId,
    });
    // 删除文档。
    const del = await fetch(`${harness.base}/api/documents/${doomedDocId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    // 资产仍在列表，详情定位失效原因明确。
    await openVocabularyFromLibrary(page);
    await page.locator('#library-vocabulary-button').click();
    const card = page.locator(`.vocab-asset-card[data-asset-id="${asset.id}"]`);
    await expect(card).toBeVisible();
    await card.locator('.vocab-open-detail').click();
    const detail = page.locator('.vocab-detail');
    const reading = detail.locator('.vocab-reading').first();
    await expect(reading.locator('.vocab-reading-sentence')).toContainText('forged papers');
    await expect(reading.locator('.vocab-location-invalid')).toContainText('原文档已从书库移除');
    await expect(reading.locator('.vocab-locate')).toHaveCount(0);

    // 重启服务（同数据目录）：资产与详情恢复。
    const dataDir = harness.service.dataDir;
    await stopService(harness.service);
    harness.service = await startService({
      dataDir,
      env: {
        READEVA_DOCLING_URL: harness.docling.base,
        READEVA_MINIMAX_BASE_URL: `${harness.minimax.base}/v1`,
        READEVA_VOCABULARY_LLM_BASE_URL: `${harness.vocabMinimax.base}/v1`,
        MINIMAX_API_KEY: 'test-vocabulary-page',
        READEVA_ECDICT_DIR: harness.dictDir,
      },
    });
    harness.base = harness.service.base;
    await page.goto(`${harness.base}/#/`);
    await page.locator('#library-vocabulary-button').click();
    await expect(page.locator(`.vocab-asset-card[data-asset-id="${asset.id}"]`)).toBeVisible();
    await page.locator(`.vocab-asset-card[data-asset-id="${asset.id}"] .vocab-open-detail`).click();
    await expect(page.locator('.vocab-detail .vocab-reading').first()).toContainText('forged papers');
  });
});
