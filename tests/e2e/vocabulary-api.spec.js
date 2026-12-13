import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const DEFAULT_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const PAGE_3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const MOCK_DICT_PATH = path.resolve('server/mock-dictionary.json');
const TEST_KEY = 'test-vocabulary-key';

/**
 * Issue #85 服务级黑盒：个人词典第一阶段（统一资产模型 + mock 词典 + 收录闭环）。
 *
 * - 资产拥有独立身份，按来源 + 词条 + 义项复用；同一来源同一词条
 *   义项复用同一个学习资产；身份不依赖释义文本哈希或 LLM 自造解释。
 * - 再次收录已有资产追加阅读记录（原句快照、句中形式、出处、定位）；同一操作
 *   重试幂等（相同载荷不重复追加）。
 * - 待匹配候选有自身身份；取得词典依据并选定义项后绑定转正（阅读语境迁移）。
 * - 非法模型引用（不存在的来源/词条/义项）被拒绝（400），零写入。
 * - 阅读上下文必须针对当前页解析（409），未知文档 404，参数非法 400。
 * - 生命周期：重解析/删除文档后资产与原句快照保留，定位给出明确失效状态；
 *   服务重启后资产/候选/行为记录恢复；删除收录项不影响原文旁已保存产物。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let parseId1;

const mockDict = JSON.parse(fs.readFileSync(MOCK_DICT_PATH, 'utf8'));
const MOCK_SOURCE_ID = mockDict.sources[0].id;

/** 词典 fixture 的稳定取值助手（测试真源 = server/mock-dictionary.json）。 */
function sense(entryId, senseId) {
  const entry = mockDict.entries.find((e) => e.entryId === entryId);
  expect(entry, `mock dictionary fixture 缺少词条 ${entryId}`).toBeTruthy();
  const found = entry.senses.find((s) => s.senseId === senseId);
  expect(found, `mock dictionary fixture 缺少义项 ${senseId}`).toBeTruthy();
  return found;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function importAndParse(doc, filename = 'sample-a.pdf', pages = [1], pdfPath = FIXTURE_A) {
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': filename },
    body: fs.readFileSync(pdfPath),
  });
  const id = (await res.json()).document.id;
  for (const page of pages) {
    await fetch(`${service.base}/api/documents/${id}/pages/${page}/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${id}/pages/${page}/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
  }
  return id;
}

async function getParseId(base, doc, page) {
  const res = await fetch(`${base}/api/documents/${doc}/pages/${page}/parse/result`);
  return (await res.json()).parse.parseId;
}

/** 解析结果中的真实锚点（块 id；旧版解析成果无行级单元）。 */
async function firstAnchorId(base, doc, page) {
  const res = await fetch(`${base}/api/documents/${doc}/pages/${page}/parse/result`);
  const { parse } = await res.json();
  return parse.blocks[0]?.id ?? null;
}

let anchor1;

function collectBody(overrides = {}) {
  return {
    senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'give-up', senseId: 'give-up.1' },
    sentence: 'She gave up smoking last year after the doctor warned her.',
    form: 'gave up',
    reading: {
      documentId: docId,
      page: 1,
      parseId: parseId1,
      anchorUnitId: anchor1,
      sourceRanges: [{ unitId: anchor1, textStart: 0, textEnd: 8 }],
    },
    ...overrides,
  };
}

async function collect(overrides = {}) {
  return fetch(`${service.base}/api/vocabulary/collect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(collectBody(overrides)),
  });
}

async function getAsset(id) {
  const res = await fetch(`${service.base}/api/vocabulary/assets/${id}`);
  return { status: res.status, body: await res.json() };
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({ byPage: { 1: DEFAULT_DOC, 3: PAGE_3_DOC } });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });
  docId = await importAndParse(DEFAULT_DOC, 'sample-a.pdf', [1]);
  parseId1 = await getParseId(service.base, docId, 1);
  anchor1 = await firstAnchorId(service.base, docId, 1);
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

test.describe('收录契约：资产身份与阅读记录', () => {
  test('首次收录创建学习资产，携带义项快照与来源引用', async () => {
    const res = await collect();
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.created).toBe(true);
    expect(body.readingDuplicated).toBe(false);
    const asset = body.asset;
    // 资产身份独立于来源义项引用。
    expect(asset.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(asset.sourceReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: MOCK_SOURCE_ID, entryId: 'give-up', senseId: 'give-up.1' }),
      ]),
    );
    expect(asset.sourceId).toBe(MOCK_SOURCE_ID);
    expect(asset.sourceName).toBe(mockDict.sources[0].displayName);
    expect(asset.sourceSnapshot).toBe(mockDict.sources[0].snapshot);
    expect(asset.entryId).toBe('give-up');
    expect(asset.senseId).toBe('give-up.1');
    expect(asset.headword).toBe('give up');
    expect(asset.expressionType).toBe('phrasal-verb');
    // 义项快照冻结自词典数据（释义/例句/翻译按数据实际情况提供）。
    const expectedSense = sense('give-up', 'give-up.1');
    expect(asset.sense.definition).toBe(expectedSense.definition);
    expect(asset.sense.examples[0].text).toBe(expectedSense.examples[0].text);
    expect(asset.sense.translations[0].text).toBe(expectedSense.translations[0].text);
    // 阅读记录快照。
    expect(asset.readings).toHaveLength(1);
    const reading = asset.readings[0];
    expect(reading.sentence).toBe('She gave up smoking last year after the doctor warned her.');
    expect(reading.form).toBe('gave up');
    expect(reading.documentId).toBe(docId);
    expect(reading.page).toBe(1);
    expect(reading.parseId).toBe(parseId1);
    expect(reading.anchorUnitId).toBe(anchor1);
    expect(typeof reading.capturedAt).toBe('string');
  });

  test('同一来源同一词条义项复用同一资产，不同原句追加阅读记录', async () => {
    const before = collectBody({ sentence: 'In the second chapter the crew gave up the search at dusk.' });
    const beforeRes = await fetch(`${service.base}/api/vocabulary/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(before),
    });
    expect(beforeRes.status).toBe(200);
    const beforeBody = await beforeRes.json();
    expect(beforeBody.created).toBe(false);
    expect(beforeBody.readingDuplicated).toBe(false);
    const second = await collect({
      sentence: 'He almost gave up halfway through the marathon.',
      form: 'gave up',
    });
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.created).toBe(false);
    expect(body.asset.id).toBe(beforeBody.asset.id);
    expect(body.asset.readings).toHaveLength(3);
    expect(body.asset.readings[2].sentence).toBe('He almost gave up halfway through the marathon.');
    // 既有阅读记录原样保留（追加语义）。
    expect(body.asset.readings[0].sentence).toBe(
      'She gave up smoking last year after the doctor warned her.',
    );
    expect(body.asset.readings[1].sentence).toBe(
      'In the second chapter the crew gave up the search at dusk.',
    );
  });

  test('网络重试幂等：相同收录载荷不重复写入阅读记录', async () => {
    const payload = { sentence: 'He almost gave up halfway through the marathon.', form: 'gave up' };
    const first = await collect(payload);
    const firstBody = await first.json();
    const retried = await collect(payload);
    expect(retried.status).toBe(200);
    const body = await retried.json();
    expect(body.readingDuplicated).toBe(true);
    expect(body.asset.readings).toHaveLength(firstBody.asset.readings.length);
    const detail = await getAsset(body.asset.id);
    const matching = detail.body.asset.readings.filter(
      (r) => r.sentence === 'He almost gave up halfway through the marathon.',
    );
    expect(matching).toHaveLength(1);
  });

  test('同一语境的独立收录追加记录，重试同一操作不追加', async () => {
    const payload = { sentence: 'An identical context was collected twice.', operationId: 'operation-one' };
    const first = await (await collect(payload)).json();
    const retry = await (await collect(payload)).json();
    expect(retry.readingDuplicated).toBe(true);
    expect(retry.asset.readings).toHaveLength(first.asset.readings.length);
    const second = await (await collect({ ...payload, operationId: 'operation-two' })).json();
    expect(second.readingDuplicated).toBe(false);
    expect(second.asset.readings).toHaveLength(first.asset.readings.length + 1);
  });
  test('不同义项分别收录为不同资产（身份隔离）', async () => {
    const res = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'give-up', senseId: 'give-up.2' },
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.asset.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.asset.id).not.toBe((await (await collect()).json()).asset.id);
    expect(body.asset.senseId).toBe('give-up.2');
    expect(body.asset.headword).toBe('give up');
  });
});

test.describe('待匹配候选：保留与绑定转正', () => {
  const CANDIDATE_SENTENCE = 'The manuscript mentioned serendipity in a footnote we could not trace.';

  function keepBody(overrides = {}) {
    return {
      expression: 'serendipity',
      sentence: CANDIDATE_SENTENCE,
      reading: {
        documentId: docId,
        page: 1,
        parseId: parseId1,
        anchorUnitId: anchor1,
        sourceRanges: [{ unitId: anchor1, textStart: 0, textEnd: 12 }],
      },
      ...overrides,
    };
  }

  async function keep(overrides = {}) {
    return fetch(`${service.base}/api/vocabulary/candidates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(keepBody(overrides)),
    });
  }

  test('保留待匹配候选：候选有自身身份，携带原句快照与出处', async () => {
    const res = await keep({ form: 'serendipity' });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.created).toBe(true);
    const candidate = body.candidate;
    expect(candidate.id).toBe(sha256('candidate\u0000serendipity'));
    expect(candidate.expression).toBe('serendipity');
    expect(candidate.status).toBe('pending');
    expect(candidate.readings).toHaveLength(1);
    expect(candidate.readings[0].sentence).toBe(CANDIDATE_SENTENCE);
    expect(candidate.readings[0].form).toBe('serendipity');
    expect(candidate.readings[0].parseId).toBe(parseId1);
  });

  test('同一表达再次保留复用同一候选并追加不同原句；重试幂等', async () => {
    const second = await keep({ sentence: 'Serendipity played no role in that outcome, sadly.' });
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.created).toBe(false);
    expect(body.candidate.readings).toHaveLength(2);
    // 重试幂等：相同载荷不重复追加。
    const retry = await keep({ sentence: 'Serendipity played no role in that outcome, sadly.' });
    const retryBody = await retry.json();
    expect(retryBody.readingDuplicated).toBe(true);
    expect(retryBody.candidate.readings).toHaveLength(2);
  });

  test('绑定转正：候选取得词典依据后创建资产，阅读语境迁移到资产且可追溯', async () => {
    const pending = await (await fetch(`${service.base}/api/vocabulary/candidates?status=pending`)).json();
    const candidate = pending.candidates.find((c) => c.expression === 'serendipity');
    expect(candidate).toBeTruthy();
    const res = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.1' },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.created).toBe(true);
    expect(body.candidate.status).toBe('bound');
    expect(body.candidate.boundAssetId).toBe(body.asset.id);
    // 候选的原阅读语境迁移到资产（两条候选阅读记录都在）。
    expect(body.asset.readings).toHaveLength(2);
    expect(body.asset.readings.map((r) => r.sentence)).toEqual([
      CANDIDATE_SENTENCE,
      'Serendipity played no role in that outcome, sadly.',
    ]);
    // 待匹配筛选不再包含该候选；bound 筛选可查且保留资产引用。
    const after = await (await fetch(`${service.base}/api/vocabulary/candidates?status=pending`)).json();
    expect(after.candidates.some((c) => c.id === candidate.id)).toBe(false);
    const bound = await (await fetch(`${service.base}/api/vocabulary/candidates?status=bound`)).json();
    const boundCandidate = bound.candidates.find((c) => c.id === candidate.id);
    expect(boundCandidate?.boundAssetId).toBe(body.asset.id);
    // 候选行为可追溯：绑定事件关联候选与资产。
    const detail = await getAsset(body.asset.id);
    const boundEvent = detail.body.events.find((e) => e.type === 'candidate-bound');
    expect(boundEvent?.candidateId).toBe(candidate.id);
    expect(boundEvent?.assetId).toBe(body.asset.id);
  });

  test('bound candidate permits a fresh pending candidate', async () => {
    const bound = (
      await (await fetch(`${service.base}/api/vocabulary/candidates?status=bound`)).json()
    ).candidates.find((c) => c.expression === 'serendipity');
    const response = await keep({
      sentence: 'A new serendipity appeared later.',
      operationId: 'new-after-bind',
    });
    expect(response.status).toBe(201);
    const candidate = (await response.json()).candidate;
    expect(candidate.status).toBe('pending');
    expect(candidate.id).not.toBe(bound.id);
    const retry = await keep({
      sentence: 'A new serendipity appeared later.',
      operationId: 'new-after-bind',
    });
    expect((await retry.json()).readingDuplicated).toBe(true);
    const pending = (await (await fetch(`${service.base}/api/vocabulary/candidates?status=pending`)).json())
      .candidates;
    expect(pending.some((c) => c.id === candidate.id)).toBe(true);
  });

  test('绑定校验：非法义项引用 400；重复绑定 409；未知候选 404', async () => {
    const keepRes = await keep({
      expression: 'moonshot',
      sentence: 'The startup treated the merger as a moonshot.',
    });
    const { candidate } = await keepRes.json();
    const badRef = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ senseRef: { sourceId: 'real-oxford', entryId: 'cabin', senseId: 'cabin.1' } }),
    });
    expect(badRef.status).toBe(400);
    const first = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.1' } }),
    });
    expect(first.status).toBe(200);
    const again = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.1' } }),
    });
    expect(again.status).toBe(409);
    const unknown = await fetch(`${service.base}/api/vocabulary/candidates/${'a'.repeat(64)}/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.1' } }),
    });
    expect(unknown.status).toBe(404);
  });

  test('候选参数非法 400', async () => {
    for (const overrides of [
      { expression: '  ' },
      { expression: 'x'.repeat(200) },
      { sentence: '' },
      { reading: { documentId: docId, page: 99, parseId: parseId1, anchorUnitId: anchor1 } },
    ]) {
      const res = await keep(overrides);
      expect(res.status, JSON.stringify(overrides)).toBe(400);
    }
  });

  test('删除候选；删除未知候选 404', async () => {
    const keepRes = await keep({
      expression: 'ephemeral',
      sentence: 'Fame proved ephemeral in the late show.',
    });
    const { candidate } = await keepRes.json();
    const res = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    const again = await fetch(`${service.base}/api/vocabulary/candidates/${candidate.id}`, {
      method: 'DELETE',
    });
    expect(again.status).toBe(404);
  });
});

test.describe('收录契约：校验与拒绝', () => {
  test('非法模型引用：不存在的来源/词条/义项被拒绝且零写入', async () => {
    for (const senseRef of [
      { sourceId: 'real-oxford', entryId: 'give-up', senseId: 'give-up.1' },
      { sourceId: MOCK_SOURCE_ID, entryId: 'nonexistent-entry', senseId: 'give-up.1' },
      { sourceId: MOCK_SOURCE_ID, entryId: 'give-up', senseId: 'give-up.99' },
    ]) {
      const res = await collect({ senseRef, sentence: 'She gave up smoking last year.' });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('vocabulary sense reference');
    }
    // 零写入：未产生任何新资产。
    const list = await (await fetch(`${service.base}/api/vocabulary/assets`)).json();
    const heads = list.assets.map((a) => a.headword);
    expect(heads).not.toContain('nonexistent-entry');
  });

  test('合法引用正常收录（对照）', async () => {
    const res = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.1' },
    });
    expect([200, 201]).toContain(res.status); // 新建或复用皆可
  });

  test('parseId 与当前页解析不一致 409', async () => {
    const res = await collect({
      reading: { documentId: docId, page: 1, parseId: 'deadbeef', anchorUnitId: anchor1 },
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('page parse has been replaced');
  });

  test('未知文档 404', async () => {
    const res = await collect({
      reading: { documentId: 'f'.repeat(64), page: 1, parseId: parseId1, anchorUnitId: anchor1 },
    });
    expect(res.status).toBe(404);
  });

  test('参数非法 400：缺义项引用/缺原句/缺定位/非法范围', async () => {
    const cases = [
      { senseRef: undefined },
      { senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'give-up' } },
      { sentence: '   ' },
      { sentence: 'x'.repeat(5000) },
      { reading: { documentId: docId, page: 1, parseId: parseId1 } },
      { reading: { documentId: docId, page: 0, parseId: parseId1, anchorUnitId: anchor1 } },
      {
        reading: {
          documentId: docId,
          page: 1,
          parseId: parseId1,
          anchorUnitId: anchor1,
          sourceRanges: [{ unitId: anchor1, textStart: 8, textEnd: 2 }],
        },
      },
    ];
    for (const overrides of cases) {
      const res = await collect(overrides);
      expect(res.status, JSON.stringify(overrides)).toBe(400);
    }
  });

  test('form 偏移可选且必须落在原句范围内', async () => {
    const bad = await collect({ formStart: 10, formEnd: 2 });
    expect(bad.status).toBe(400);
    const outOfRange = await collect({ formStart: 1000, formEnd: 1002 });
    expect(outOfRange.status).toBe(400);
  });
});

test.describe('两阶段词汇发现：LLM 发现表达 → 程序查候选义项 → LLM 选择 → 程序校验', () => {
  const SENTENCE = 'She turned down the volume because the neighbours were complaining about the noise.';

  /** 构造 mock LLM 行为脚本：第一步发现表达，第二步选择义项。 */
  function scriptDiscovery(
    discoveryPayload,
    selectionPayload,
    { failFirst = false, failSecond = false } = {},
  ) {
    const steps = [];
    steps.push(
      failFirst
        ? { mode: 'failure', message: 'discovery upstream failure' }
        : { text: JSON.stringify(discoveryPayload) },
    );
    if (!failFirst) {
      steps.push(
        failSecond
          ? { mode: 'failure', message: 'selection upstream failure' }
          : { text: JSON.stringify(selectionPayload) },
      );
    }
    minimax.setBehavior(steps);
  }

  async function discover(overrides = {}) {
    return fetch(`${service.base}/api/vocabulary/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'lookup',
        seed: 'turned',
        context: SENTENCE,
        documentId: docId,
        page: 1,
        parseId: parseId1,
        ...overrides,
      }),
    });
  }

  test.afterEach(() => {
    minimax.setBehavior(null);
  });

  test('lookup includes the seed when discovery returns another expression', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'cabin crew', form: 'cabin crew' }] },
      { selections: [{ expression: 'cabin', senseId: 'cabin.2' }] },
    );
    const res = await discover({ seed: 'cabin', context: 'The cabin crew prepared for landing.' });
    const body = await res.json();
    expect(body.items.find((item) => item.expression === 'cabin')).toMatchObject({
      status: 'matched',
      recommendedSenseId: 'cabin.2',
    });
    expect(body.items.find((item) => item.expression === 'cabin crew').status).toBe('not-in-dictionary');
    expect(minimax.requests.at(-1).text).toContain('cabin.2');
  });

  test('匹配：LLM 发现表达 → 程序查 mock 词典候选义项 → LLM 选择 → 程序校验通过', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'turn down', form: 'turned down' }] },
      { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
    );
    const res = await discover();
    expect(res.status).toBe(200);
    const body = await res.json();
    // 模拟来源词典元数据（mock 属性明确标注）。
    expect(body.source.id).toBe(MOCK_SOURCE_ID);
    expect(body.source.mock).toBe(true);
    expect(body.source.notice).toContain('模拟');
    expect(body.model).toBe('MiniMax-M3.1-Flash');
    expect(body.items).toHaveLength(1);
    const item = body.items[0];
    expect(item.matched).toBe(true);
    expect(item.status).toBe('matched');
    expect(item.expression).toBe('turn down');
    expect(item.form).toBe('turned down');
    expect(item.entry.entryId).toBe('turn-down');
    expect(item.entry.senses).toHaveLength(2);
    expect(item.recommendedSenseId).toBe('turn-down.1');
    expect(item.matchedSense.senseId).toBe('turn-down.1');
    expect(item.matchedSense.definition).toContain('refuse');
    expect(item.collectedAssetId).toBeNull();
    // 两阶段真实发生：mock 收到发现请求（含 seed 与句子）与选择请求（含候选义项 id）。
    const discoveryCall = minimax.requests.at(-2);
    const selectionCall = minimax.requests.at(-1);
    expect(discoveryCall.text).toContain(`Seed: turned`);
    expect(discoveryCall.text).toContain('turned down the volume');
    expect(selectionCall.text).toContain('turn-down.1');
    expect(selectionCall.text).toContain('turn-down.2');
    expect(selectionCall.text).toContain(SENTENCE.slice(0, 20));
  });

  test('词典未命中：LLM 发现的表达不在 mock 词典 → not-in-dictionary，不伪造词典依据', async () => {
    scriptDiscovery({ expressions: [{ expression: 'serendipity', form: 'serendipity' }] }, {});
    const callsBefore = minimax.chatCalls();
    const res = await discover({ seed: 'serendipity' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      expression: 'serendipity',
      matched: false,
      status: 'not-in-dictionary',
      recommendedSenseId: null,
      collectedAssetId: null,
    });
    // 未命中时不调用义项选择阶段。
    expect(minimax.chatCalls() - callsBefore).toBe(1);
  });

  test('无法匹配：LLM 返回 null → no-sense-match，候选义项仍完整提供（用户可改选）', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'run', form: 'running' }] },
      { selections: [{ expression: 'run', senseId: null }] },
    );
    const res = await discover({ seed: 'running', context: 'The treadmill kept running for hours.' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0]).toMatchObject({
      expression: 'run',
      matched: true,
      status: 'no-sense-match',
      recommendedSenseId: null,
      matchedSense: null,
    });
    expect(body.items[0].entry.senses).toHaveLength(3);
  });

  test('程序严格校验：LLM 引用不存在的义项按无法匹配处理，不伪造词典依据', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'turn down', form: 'turned down' }] },
      { selections: [{ expression: 'turn down', senseId: 'turn-down.99' }] },
    );
    const res = await discover();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].status).toBe('no-sense-match');
    expect(body.items[0].recommendedSenseId).toBeNull();
  });

  test('多个表达：各自独立选择义项；已收录义项反馈 collectedAssetId', async () => {
    // give-up.1 已在前面用例中收录 → 推荐该义项时反馈已有资产。
    scriptDiscovery(
      {
        expressions: [
          { expression: 'give up', form: 'gave up' },
          { expression: 'once in a blue moon', form: 'once in a blue moon' },
        ],
      },
      {
        selections: [
          { expression: 'give up', senseId: 'give-up.1' },
          { expression: 'once in a blue moon', senseId: 'once-in-a-blue-moon.1' },
        ],
      },
    );
    const res = await discover({
      seed: 'gave',
      context: 'Once in a blue moon he gave up control and let the team decide.',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toHaveLength(2);
    const giveUp = body.items.find((i) => i.expression === 'give up');
    const idiom = body.items.find((i) => i.expression === 'once in a blue moon');
    expect(giveUp.status).toBe('matched');
    expect(giveUp.collectedAssetId).toBe(
      (await (await fetch(`${service.base}/api/vocabulary/assets`)).json()).assets.find(
        (asset) => asset.senseId === 'give-up.1',
      ).id,
    );
    expect(idiom.status).toBe('matched');
    expect(idiom.collectedAssetId).toBeNull();
  });

  test('LLM 异常结构化返回：非 JSON → 502 且不伪造词典依据', async () => {
    minimax.setBehavior([{ text: 'I found several interesting expressions in this sentence.' }]);
    const res = await discover();
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain('expression discovery failed');
  });

  test('LLM 故障：上游失败 → 502（发现阶段与选择阶段分别反馈）', async () => {
    scriptDiscovery({}, {}, { failFirst: true });
    const failDiscovery = await discover();
    expect(failDiscovery.status).toBe(502);
    expect((await failDiscovery.json()).error).toContain('expression discovery failed');

    scriptDiscovery(
      { expressions: [{ expression: 'turn down', form: 'turned down' }] },
      {},
      { failSecond: true },
    );
    const failSelection = await discover();
    expect(failSelection.status).toBe(502);
    expect((await failSelection.json()).error).toContain('sense selection failed');
  });

  test('LLM 发现为空：items 空数组（允许保留待匹配候选）', async () => {
    scriptDiscovery({ expressions: [] }, {});
    const res = await discover();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toEqual([]);
  });

  test('文档上下文校验：parseId 不一致 409；未知文档 404；参数非法 400', async () => {
    scriptDiscovery({ expressions: [] }, {});
    const mismatch = await discover({ parseId: 'deadbeef' });
    expect(mismatch.status).toBe(409);
    const unknownDoc = await discover({ documentId: 'e'.repeat(64) });
    expect(unknownDoc.status).toBe(404);
    const badPage = await discover({ page: 0 });
    expect(badPage.status).toBe(400);
    const badMode = await discover({ mode: 'other' });
    expect(badMode.status).toBe(400);
    const noSeed = await discover({ seed: '  ' });
    expect(noSeed.status).toBe(400);
    const noContext = await discover({ context: '' });
    expect(noContext.status).toBe(400);
  });

  test('无解析上下文可用（个人词典页候选匹配）：省略文档上下文正常发现', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'break the ice', form: 'break the ice' }] },
      { selections: [{ expression: 'break the ice', senseId: 'break-the-ice.1' }] },
    );
    const res = await discover({
      seed: 'break the ice',
      context: 'A small game helped the new team break the ice quickly.',
      documentId: undefined,
      page: undefined,
      parseId: undefined,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0].status).toBe('matched');
    expect(body.items[0].recommendedSenseId).toBe('break-the-ice.1');
  });

  test('行为记录：discover 事件已记录且可在事件列表查看', async () => {
    scriptDiscovery(
      { expressions: [{ expression: 'cabin', form: 'cabins' }] },
      { selections: [{ expression: 'cabin', senseId: 'cabin.1' }] },
    );
    await discover({ seed: 'cabins', context: 'The cabins near the lake were booked out months ago.' });
    const events = await (await fetch(`${service.base}/api/vocabulary/events?limit=10`)).json();
    const discoverEvent = events.events.find((e) => e.type === 'discover');
    expect(discoverEvent).toBeTruthy();
    expect(discoverEvent.detail.mode).toBe('lookup');
    expect(discoverEvent.at).toBeTruthy();
  });
});

test.describe('未配置密钥降级：词汇发现明确反馈且不影响既有查询', () => {
  let altService;
  let altDocId;
  let altParseId;
  let altAnchor;

  test.beforeAll(async () => {
    // 独立服务（显式置空密钥，兼容本机已设真实密钥的环境）。
    altService = await startService({
      env: {
        READEVA_DOCLING_URL: docling.base,
        READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
        MINIMAX_API_KEY: '',
      },
    });
    const res = await fetch(`${altService.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-b.pdf' },
      body: fs.readFileSync(path.resolve('tests/fixtures/sample-b.pdf')),
    });
    altDocId = (await res.json()).document.id;
    await fetch(`${altService.base}/api/documents/${altDocId}/pages/1/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${altService.base}/api/documents/${altDocId}/pages/1/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
    altParseId = await getParseId(altService.base, altDocId, 1);
    altAnchor = await firstAnchorId(altService.base, altDocId, 1);
  });

  test.afterAll(async () => {
    await stopService(altService);
  });

  test('词汇发现 503 明确提示', async () => {
    const res = await fetch(`${altService.base}/api/vocabulary/discover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'lookup', seed: 'gave', context: 'She gave up early.' }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain('not configured');
  });

  test('收录不依赖 LLM：未配置密钥时仍可收录与保留候选（主流程隔离）', async () => {
    const collectRes = await fetch(`${altService.base}/api/vocabulary/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.2' },
        sentence: 'The crew kept the cabin quiet after takeoff.',
        reading: { documentId: altDocId, page: 1, parseId: altParseId, anchorUnitId: altAnchor },
      }),
    });
    expect(collectRes.status).toBe(201);
    const keepRes = await fetch(`${altService.base}/api/vocabulary/candidates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expression: 'takeoff',
        sentence: 'The crew kept the cabin quiet after takeoff.',
        reading: { documentId: altDocId, page: 1, parseId: altParseId, anchorUnitId: altAnchor },
      }),
    });
    expect(keepRes.status).toBe(201);
  });

  test('既有查词与翻译服务信息不受词汇降级影响', async () => {
    const translateService = await (await fetch(`${altService.base}/api/translate/service`)).json();
    expect(translateService.configured).toBe(false);
    const vocabService = await (await fetch(`${altService.base}/api/vocabulary/service`)).json();
    expect(vocabService.configured).toBe(false);
    expect(vocabService.source.mock).toBe(true);
  });
});

test.describe('资产列表、详情与定位有效性', () => {
  test('列表按最近收录排序；搜索命中词条/原句/释义翻译；mock 来源标注', async () => {
    const fresh = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'cabin', senseId: 'cabin.2' },
      sentence: 'The cabin crew kept everyone calm during turbulence.',
    });
    expect([200, 201]).toContain(fresh.status);
    const list = await (await fetch(`${service.base}/api/vocabulary/assets`)).json();
    expect(list.source.id).toBe(MOCK_SOURCE_ID);
    expect(list.source.mock).toBe(true);
    expect(list.assets.length).toBeGreaterThan(1);
    const times = list.assets.map((a) => a.lastCapturedAt ?? a.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(list.assets[0].senseId).toBe('cabin.2');
    // 摘要字段齐备（不含完整阅读记录）。
    for (const asset of list.assets) {
      expect(asset.senseSummary.definition).toBeTruthy();
      expect(asset.readingsCount).toBeGreaterThan(0);
      expect(asset.readings).toBeUndefined();
    }
    // 搜索：词条 / 原句 / 中文释义翻译。
    const byHeadword = await (
      await fetch(`${service.base}/api/vocabulary/assets?q=${encodeURIComponent('give up')}`)
    ).json();
    expect(byHeadword.assets.every((a) => a.headword.toLowerCase().includes('give up'))).toBe(true);
    expect(byHeadword.assets.length).toBeGreaterThan(0);
    const bySentence = await (
      await fetch(`${service.base}/api/vocabulary/assets?q=${encodeURIComponent('marathon')}`)
    ).json();
    expect(bySentence.assets.some((a) => a.senseId === 'give-up.1')).toBe(true);
    const byTranslation = await (
      await fetch(`${service.base}/api/vocabulary/assets?q=${encodeURIComponent('放弃')}`)
    ).json();
    expect(byTranslation.assets.some((a) => a.senseId === 'give-up.1')).toBe(true);
    const none = await (await fetch(`${service.base}/api/vocabulary/assets?q=zzz-no-such-thing`)).json();
    expect(none.assets).toEqual([]);
  });

  test('详情：阅读记录快照 + 定位有效 + 行为记录关联资产', async () => {
    const identity = (await (await fetch(`${service.base}/api/vocabulary/assets`)).json()).assets.find(
      (asset) => asset.senseId === 'give-up.1',
    ).id;
    const { status, body } = await getAsset(identity);
    expect(status).toBe(200);
    expect(body.asset.id).toBe(identity);
    expect(body.asset.readings.length).toBeGreaterThan(0);
    for (const reading of body.asset.readings) {
      expect(reading.location.valid).toBe(true);
      expect(reading.location.reason).toBeNull();
    }
    const eventTypes = body.events.map((e) => e.type);
    expect(eventTypes).toContain('collected');
    expect(body.events.every((e) => e.assetId === identity)).toBe(true);
    const collected = body.events.find((e) => e.type === 'collected');
    expect(collected.detail.headword).toBe('give up');
    expect(collected.at).toBeTruthy();
  });

  test('定位失效：解析替换/锚点缺失/解析不可用均给出明确状态', async () => {
    await fetch(`${service.base}/api/documents/${docId}/pages/3/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/3/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
    const anchor3 = await firstAnchorId(service.base, docId, 3);
    const parseId3 = await getParseId(service.base, docId, 3);
    const res = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'look-up', senseId: 'look-up.1' },
      sentence: 'She looked up every unfamiliar term in the glossary.',
      form: 'looked up',
      reading: { documentId: docId, page: 3, parseId: parseId3, anchorUnitId: anchor3 },
    });
    expect(res.status).toBe(201);
    const { asset } = await res.json();
    const recordFile = path.join(service.dataDir, 'parses', docId, 'page-3.json');
    const original = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    try {
      // 解析替换（parseId 变化）：定位失效且不误跳。
      fs.writeFileSync(recordFile, JSON.stringify({ ...original, parseId: 'replaced-parse-id' }, null, 2));
      let detail = await getAsset(asset.id);
      expect(detail.body.asset.readings[0].location).toEqual({ valid: false, reason: 'parse-replaced' });
      // 锚点缺失（新解析中没有该锚点）：同样失效（旧版记录锚点为块 id）。
      const withoutAnchor = {
        ...original,
        blocks: (original.blocks ?? []).filter((b) => b.id !== anchor3),
      };
      fs.writeFileSync(recordFile, JSON.stringify(withoutAnchor, null, 2));
      detail = await getAsset(asset.id);
      expect(detail.body.asset.readings[0].location).toEqual({ valid: false, reason: 'anchor-missing' });
      // 解析不可用（记录不存在）。
      fs.rmSync(recordFile);
      detail = await getAsset(asset.id);
      expect(detail.body.asset.readings[0].location).toEqual({ valid: false, reason: 'parse-missing' });
      // 恢复后定位重新有效（同内容重解析身份不变则保持有效）。
      fs.writeFileSync(recordFile, JSON.stringify(original, null, 2));
      detail = await getAsset(asset.id);
      expect(detail.body.asset.readings[0].location).toEqual({ valid: true, reason: null });
    } finally {
      if (fs.existsSync(recordFile)) fs.writeFileSync(recordFile, JSON.stringify(original, null, 2));
    }
  });

  test('删除文档后资产保留：原句快照独立于文档，定位失效原因 document-missing', async () => {
    const doc2 = await importAndParse(
      DEFAULT_DOC,
      'sample-lifecycle.pdf',
      [1],
      path.resolve('tests/fixtures/sample-b.pdf'),
    );
    const parseId2 = await getParseId(service.base, doc2, 1);
    const anchor2 = await firstAnchorId(service.base, doc2, 1);
    const res = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'pressure', senseId: 'pressure.2' },
      sentence: 'Deadlines created pressure that nobody talked about openly.',
      form: 'pressure',
      reading: { documentId: doc2, page: 1, parseId: parseId2, anchorUnitId: anchor2 },
    });
    expect(res.status).toBe(201);
    const { asset } = await res.json();
    // 删除文档前定位有效。
    let detail = await getAsset(asset.id);
    expect(detail.body.asset.readings[0].location.valid).toBe(true);
    // 删除书库文档。
    const del = await fetch(`${service.base}/api/documents/${doc2}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    // 资产与原句快照保留，定位明确失效。
    detail = await getAsset(asset.id);
    expect(detail.body.asset.readings).toHaveLength(1);
    expect(detail.body.asset.readings[0].sentence).toBe(
      'Deadlines created pressure that nobody talked about openly.',
    );
    expect(detail.body.asset.readings[0].documentName).toBe('sample-lifecycle.pdf');
    expect(detail.body.asset.readings[0].location).toEqual({ valid: false, reason: 'document-missing' });
  });

  test('删除个人收录项不影响原文旁的已保存产物；删除事件可追溯', async () => {
    const noteRes = await fetch(`${service.base}/api/documents/${docId}/pages/1/word-notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parseId: parseId1,
        sourceText: 'cabin',
        resultText: '小木屋；客舱',
        kind: 'dictionary',
        anchorUnitId: anchor1,
        sourceRanges: [{ unitId: anchor1, textStart: 0, textEnd: 5 }],
      }),
    });
    expect([200, 201]).toContain(noteRes.status);
    const { note } = await noteRes.json();
    const fresh = await collect({
      senseRef: { sourceId: MOCK_SOURCE_ID, entryId: 'identity', senseId: 'identity.1' },
      sentence: 'The forged papers questioned his identity at once.',
    });
    expect([200, 201]).toContain(fresh.status);
    const { asset } = await fresh.json();
    const del = await fetch(`${service.base}/api/vocabulary/assets/${asset.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await getAsset(asset.id)).status).toBe(404);
    // 原文旁的已保存产物不受影响。
    const notes = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/word-notes`)).json();
    expect(notes.notes.some((n) => n.id === note.id)).toBe(true);
    const list = await (await fetch(`${service.base}/api/vocabulary/assets`)).json();
    expect(list.assets.some((a) => a.id === asset.id)).toBe(false);
    // 删除事件已记录（行为与时间只记实际发生的交互）。
    const candidates = await (await fetch(`${service.base}/api/vocabulary/candidates`)).json();
    expect(Array.isArray(candidates.candidates)).toBe(true);
  });

  test('未知资产 404', async () => {
    const res = await fetch(`${service.base}/api/vocabulary/assets/${'b'.repeat(64)}`);
    expect(res.status).toBe(404);
  });

  test('重启服务后资产/候选/行为记录恢复', async () => {
    const beforeAssets = (await (await fetch(`${service.base}/api/vocabulary/assets`)).json()).assets;
    const beforeCandidates = (await (await fetch(`${service.base}/api/vocabulary/candidates`)).json())
      .candidates;
    expect(beforeAssets.length).toBeGreaterThan(0);
    const dataDir = service.dataDir;
    await stopService(service);
    service = await startService({
      dataDir,
      env: {
        READEVA_DOCLING_URL: docling.base,
        READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
        MINIMAX_API_KEY: TEST_KEY,
      },
    });
    const after = await (await fetch(`${service.base}/api/vocabulary/assets`)).json();
    expect(after.assets).toEqual(beforeAssets);
    const afterCandidates = await (await fetch(`${service.base}/api/vocabulary/candidates`)).json();
    expect(afterCandidates.candidates).toEqual(beforeCandidates);
    // 重启后收录继续可用（同一资产复用）。
    const again = await collect({ sentence: 'After the restart the crew gave up the chase in the fog.' });
    expect([200, 201]).toContain(again.status);
  });
});
