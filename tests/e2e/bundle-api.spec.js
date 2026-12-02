import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
/** 带布局数据的解析结果（Issue #36：区域译文 + 布局数据随成果包往返）。 */
const LAYOUT_DOC = path.resolve('tests/fixtures/docling/layout-page.json');
const TEST_KEY = 'test-key-123';

/**
 * Issue #10 服务级用例（mock Docling/MiniMax 固定结果）：成果包导出内容与快照一致性
 * （并发解析替换/翻译写入期间不出错配）、导入结构与内容身份校验（错误匹配零写入）、
 * 冲突页数与三种选择（覆盖/仅补缺/取消）、成果往返恢复（解析+译文+资源+阅读位置）、
 * 并发保存（导入与在途翻译共用译文串行链）、空书库迁移往返。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let docBId;
/** 第 1 页（default-page.json）解析身份与内容块。 */
let parseId1;
let page1Blocks;
let parseId3;
/** 导出后的成果包（setup 时快照：页 1/3、译文 2 条、阅读位置 3:1.5）。 */
let bundleA;

function apiUrl(suffix) {
  return `${service.base}/api/documents/${docId}${suffix}`;
}

async function j(url, options = {}) {
  const res = await fetch(url, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* 无 JSON 响应体 */
  }
  return { status: res.status, body, headers: res.headers };
}

async function postInspect(target, bundle) {
  return j(`${service.base}/api/documents/${target}/bundle/inspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bundle),
  });
}

async function postImport(target, bundle, mode) {
  return j(`${service.base}/api/documents/${target}/bundle/import?mode=${encodeURIComponent(mode)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bundle),
  });
}

async function exportBundle(target = docId) {
  const res = await fetch(`${service.base}/api/documents/${target}/bundle`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-disposition')).toContain('attachment');
  return res.json();
}

async function parsePageAndWait(doc, page) {
  await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`);
      return (await res.json()).status;
    })
    .toBe('succeeded');
  const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse/result`);
  return (await res.json()).parse;
}

async function postTranslation(doc, page, body) {
  return j(`${service.base}/api/documents/${doc}/pages/${page}/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getTranslations(doc, page) {
  const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/translations`);
  return res.json();
}

async function getProgress(doc) {
  return (await j(`${service.base}/api/documents/${doc}/progress`)).body.progress;
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({ byPage: { 3: PAGE3_DOC, 4: LAYOUT_DOC } });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });

  const impA = await j(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  expect(impA.status).toBe(201);
  docId = impA.body.document.id;

  const impB = await j(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-b.pdf' },
    body: fs.readFileSync(FIXTURE_B),
  });
  docBId = impB.body.document.id;
  expect(docBId).not.toBe(docId);

  const page1 = await parsePageAndWait(docId, 1);
  parseId1 = page1.parseId;
  page1Blocks = page1.blocks;
  parseId3 = (await parsePageAndWait(docId, 3)).parseId;

  const block = page1Blocks.find((b) => b.kind === 'paragraph');
  expect(
    (await postTranslation(docId, 1, { parseId: parseId1, source: { kind: 'block', blockId: block.id } }))
      .status,
  ).toBe(201);
  expect(
    (
      await postTranslation(docId, 1, {
        parseId: parseId1,
        source: { kind: 'selection', text: 'snapshot selection' },
      })
    ).status,
  ).toBe(201);

  await j(`${service.base}/api/documents/${docId}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 3, zoom: 1.5 }),
  });

  const pageB1 = await parsePageAndWait(docBId, 1);
  expect(pageB1.parseId).toBeTruthy();

  bundleA = await exportBundle();
  expect(bundleA.pages.map((p) => p.page)).toEqual([1, 3]);
  expect(bundleA.readingPosition).toEqual({ page: 3, zoom: 1.5 });
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

/* ---------------- 导出内容 ---------------- */

test('导出包含页解析、绑定译文、资源、阅读位置、内容身份与格式版本；不含 PDF', async () => {
  expect(bundleA.kind).toBe('readeva.bundle');
  expect(bundleA.formatVersion).toBe(1);
  expect(bundleA.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  // PDF 内容身份随包携带（文档名只是元数据）。
  expect(bundleA.document).toEqual({ sha256: docId, name: 'sample-a.pdf', pageCount: 8 });
  expect(bundleA.readingPosition).toEqual({ page: 3, zoom: 1.5 });

  const page1 = bundleA.pages[0];
  expect(page1.page).toBe(1);
  expect(page1.parseId).toBe(parseId1);
  expect(page1.stale ?? false).toBe(false);
  // 页解析整体随包（含结构化内容块与相关资源）。
  expect(page1.parse.status).toBe('succeeded');
  expect(page1.parse.parseId).toBe(parseId1);
  expect(page1.parse.blocks).toEqual(page1Blocks);
  expect(page1.parse.updatedAt).toBeTruthy();
  // 绑定译文随包（按页记录 parseId 取得）。
  const ids = page1.translations.map((t) => t.id);
  expect(ids).toContain(`block:${page1Blocks.find((b) => b.kind === 'paragraph').id}|zh`);
  expect(ids.some((id) => id.startsWith('selection:'))).toBe(true);
  for (const entry of page1.translations) {
    expect(entry.parseId).toBe(parseId1);
  }

  // 第 3 页：图片资源（data URI）随内容块进入成果包。
  const page3 = bundleA.pages[1];
  expect(page3.parseId).toBe(parseId3);
  const image = page3.parse.blocks.find((b) => b.kind === 'image');
  expect(image?.image?.uri).toMatch(/^data:image\//);

  // 默认不包含 PDF：包内无 PDF 字节特征。
  expect(JSON.stringify(bundleA)).not.toContain('%PDF-');
});

test('导出按当前页记录 parseId 取译文：translations 目录残留文件不进包（#9 残留守卫）', async () => {
  // 直接在磁盘上种入一个非当前 parseId 的译文文件（模拟 #9 讨论过的清除残留）。
  const strayParseId = 'a'.repeat(64);
  const strayFile = path.join(service.dataDir, 'translations', docId, `${strayParseId}.json`);
  fs.mkdirSync(path.dirname(strayFile), { recursive: true });
  fs.writeFileSync(
    strayFile,
    JSON.stringify({
      schemaVersion: 1,
      documentId: docId,
      parseId: strayParseId,
      translations: {
        'selection:stray|zh': {
          id: 'selection:stray|zh',
          sourceKey: 'selection:stray',
          targetLanguage: 'zh',
          sourceKind: 'selection',
          sourceText: 'STRAY-RESIDUE-MARKER',
          text: '【译】STRAY-RESIDUE-MARKER',
          parseId: strayParseId,
        },
      },
    }),
  );

  const bundle = await exportBundle();
  expect(JSON.stringify(bundle)).not.toContain('STRAY-RESIDUE-MARKER');
  // 各页译文仍按页记录 parseId 绑定。
  for (const page of bundle.pages) {
    for (const entry of page.translations) {
      expect(entry.parseId).toBe(page.parseId);
    }
  }
  fs.rmSync(strayFile, { force: true });
});

test('导出快照一致性：解析替换与慢翻译并发写入期间，包内页解析与译文不错配', async () => {
  // 第 2 页：先解析并翻译（旧身份 parseId2a）。
  const old = await parsePageAndWait(docId, 2);
  const parseId2a = old.parseId;
  const block2a = old.blocks.find((b) => b.kind === 'paragraph');
  expect(
    (await postTranslation(docId, 2, { parseId: parseId2a, source: { kind: 'block', blockId: block2a.id } }))
      .status,
  ).toBe(201);

  // 慢翻译在途（mock 延迟长于重新解析耗时，保证返回时替换已完成）+ 并发重新解析替换。
  minimax.setDelay(4000);
  const callsBefore = minimax.chatCalls();
  const pending = postTranslation(docId, 2, {
    parseId: parseId2a,
    source: { kind: 'selection', text: 'snapshot race selection' },
  });
  await expect.poll(async () => minimax.chatCalls(), { timeout: 5000 }).toBe(callsBefore + 1);

  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  docling.setConvertDelay(120);
  await fetch(`${service.base}/api/documents/${docId}/pages/2/reparse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const res = await fetch(`${service.base}/api/documents/${docId}/pages/2/parse`);
      return (await res.json()).status;
    })
    .toBe('succeeded');
  const parseId2b = (
    await (await fetch(`${service.base}/api/documents/${docId}/pages/2/parse/result`)).json()
  ).parse.parseId;
  expect(parseId2b).not.toBe(parseId2a);

  // 替换完成后、慢翻译仍在途：导出快照必须关联一致（页记录 parseId 与其绑定译文同源）。
  const mid = await exportBundle();
  const midPage2 = mid.pages.find((p) => p.page === 2);
  expect([parseId2a, parseId2b]).toContain(midPage2.parseId);
  expect(midPage2.parse.parseId).toBe(midPage2.parseId);
  for (const entry of midPage2.translations) {
    expect(entry.parseId).toBe(midPage2.parseId);
  }

  // 旧身份在途翻译返回：防污染 409，不写入。
  const late = await pending;
  expect(late.status).toBe(409);
  expect(late.body.error).toBe('page parse replaced during translation');
  minimax.setDelay(0);
  docling.setBehavior(null);
  docling.setConvertDelay(0);

  // 平息后导出：新身份、零旧译文（#9 替换清除了旧 parseId 绑定译文）。
  const settled = await exportBundle();
  const settledPage2 = settled.pages.find((p) => p.page === 2);
  expect(settledPage2.parseId).toBe(parseId2b);
  expect(settledPage2.translations).toEqual([]);
  const list = await getTranslations(docId, 2);
  expect(list.parseId).toBe(parseId2b);
  expect(list.translations).toEqual([]);
});

/* ---------------- 导入校验（错误匹配零写入） ---------------- */

test('导入校验：结构无效 400（版本/身份/页记录/译文/重复页/非 JSON），零写入', async () => {
  const before = {
    result: JSON.stringify(await (await fetch(apiUrl('/pages/1/parse/result'))).json()),
    translations: JSON.stringify(await getTranslations(docId, 1)),
    progress: JSON.stringify(await getProgress(docId)),
  };

  const cases = [
    ['缺少格式版本', { ...bundleA, formatVersion: undefined }],
    ['未知更高版本', { ...bundleA, formatVersion: 99 }],
    ['kind 不符', { ...bundleA, kind: 'other.bundle' }],
    ['身份字段非法', { ...bundleA, document: { ...bundleA.document, sha256: 'nothex' } }],
    ['pages 非数组', { ...bundleA, pages: 'nope' }],
    [
      '页 parseId 与记录不一致',
      (() => {
        const copy = structuredClone(bundleA);
        copy.pages[0].parse.parseId = 'f'.repeat(64);
        return copy;
      })(),
    ],
    [
      '译文 id 与来源/语言不一致',
      (() => {
        const copy = structuredClone(bundleA);
        copy.pages[0].translations[0].id = 'broken|id';
        return copy;
      })(),
    ],
    [
      '译文 parseId 与页身份不一致',
      (() => {
        const copy = structuredClone(bundleA);
        copy.pages[0].translations[0].parseId = 'e'.repeat(64);
        return copy;
      })(),
    ],
    ['重复页', { ...bundleA, pages: [bundleA.pages[0], bundleA.pages[0]] }],
    [
      '页码超出文档页数',
      (() => {
        const copy = structuredClone(bundleA);
        copy.pages[0].page = 999;
        return copy;
      })(),
    ],
  ];
  for (const [name, bad] of cases) {
    const inspect = await postInspect(docId, bad);
    expect(inspect.status, name).toBe(400);
    expect(inspect.body.error, name).toBeTruthy();
    const apply = await postImport(docId, bad, 'overwrite');
    expect(apply.status, `apply ${name}`).toBe(400);
  }

  // 非 JSON 请求体：400（不写任何成果）。
  const raw = await fetch(apiUrl('/bundle/inspect'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not-json-at-all',
  });
  expect(raw.status).toBe(400);

  const after = {
    result: JSON.stringify(await (await fetch(apiUrl('/pages/1/parse/result'))).json()),
    translations: JSON.stringify(await getTranslations(docId, 1)),
    progress: JSON.stringify(await getProgress(docId)),
  };
  expect(after).toEqual(before);
});

test('导入校验：PDF 内容身份不符 409，零写入（错误 PDF 拒绝）', async () => {
  const bBefore = {
    result: JSON.stringify(
      await (await fetch(`${service.base}/api/documents/${docBId}/pages/1/parse/result`)).json(),
    ),
    translations: JSON.stringify(await getTranslations(docBId, 1)),
    progress: JSON.stringify(await getProgress(docBId)),
  };

  const inspect = await postInspect(docBId, bundleA);
  expect(inspect.status).toBe(409);
  expect(inspect.body.code).toBe('identity-mismatch');
  expect(inspect.body.error).toContain('内容身份不匹配');
  expect(inspect.body.error).toContain('未写入任何成果');

  for (const mode of ['overwrite', 'missing']) {
    const apply = await postImport(docBId, bundleA, mode);
    expect(apply.status, `apply ${mode}`).toBe(409);
  }

  const bAfter = {
    result: JSON.stringify(
      await (await fetch(`${service.base}/api/documents/${docBId}/pages/1/parse/result`)).json(),
    ),
    translations: JSON.stringify(await getTranslations(docBId, 1)),
    progress: JSON.stringify(await getProgress(docBId)),
  };
  expect(bAfter).toEqual(bBefore);
});

test('端点错误：未知文档 404（导出/校验/导入）、非法模式 400', async () => {
  const unknown = '0'.repeat(64);
  expect((await j(`${service.base}/api/documents/${unknown}/bundle`)).status).toBe(404);
  expect((await postInspect(unknown, bundleA)).status).toBe(404);
  expect((await postImport(unknown, bundleA, 'overwrite')).status).toBe(404);
  expect((await postImport(docId, bundleA, 'nope')).status).toBe(400);
  expect((await postImport(docId, bundleA, '')).status).toBe(400);
});

/* ---------------- 冲突页数与三种选择 ---------------- */

test('冲突页数与三种选择：取消零写入 → 仅补缺不触碰已有页 → 覆盖整体替换', async () => {
  // 当前快照：页 1/2/3 均有成果；阅读位置 3:1.5。
  const bundle = await exportBundle();
  expect(bundle.pages.map((p) => p.page)).toEqual([1, 2, 3]);

  // 造冲突状态：删第 2/3 页本地记录（缺失）；给第 1 页加一条本地独有译文（仅补缺不得清除）。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-2.json'), { force: true });
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-3.json'), { force: true });
  const extra = await postTranslation(docId, 1, {
    parseId: parseId1,
    source: { kind: 'selection', text: 'missing-mode keeps local translation' },
  });
  expect(extra.status).toBe(201);
  await j(`${service.base}/api/documents/${docId}/progress`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 5, zoom: 1.0 }),
  });

  // 校验（零写入）：冲突页数 1、缺失页数 2。
  const page1File = path.join(service.dataDir, 'parses', docId, 'page-1.json');
  const progressFile = path.join(service.dataDir, 'progress', `${docId}.json`);
  const beforeFiles = {
    page1: fs.readFileSync(page1File, 'utf8'),
    progress: fs.readFileSync(progressFile, 'utf8'),
  };
  const inspect = await postInspect(docId, bundle);
  expect(inspect.status).toBe(200);
  expect(inspect.body.matched).toBe(true);
  expect(inspect.body.document).toEqual({ id: docId, name: 'sample-a.pdf', pageCount: 8 });
  expect(inspect.body.bundle.pageCount).toBe(3);
  expect(inspect.body.conflicts.conflictPages).toEqual([1]);
  expect(inspect.body.conflicts.missingPages).toEqual([2, 3]);
  const afterFiles = {
    page1: fs.readFileSync(page1File, 'utf8'),
    progress: fs.readFileSync(progressFile, 'utf8'),
  };
  expect(afterFiles).toEqual(beforeFiles); // 取消 = 零写入：校验端点不落任何盘

  // 仅导入缺失页面：只写缺失页；已有页的解析与译文（含本地独有译文）不触碰。
  const missing = await postImport(docId, bundle, 'missing');
  expect(missing.status).toBe(200);
  expect(missing.body.mode).toBe('missing');
  expect(missing.body.writtenPages).toEqual([2, 3]);
  expect(missing.body.replacedPages).toEqual([]);
  expect(missing.body.skippedPages).toEqual([1]);
  expect(missing.body.readingPosition).toEqual({ page: 3, zoom: 1.5 });

  const page2 = await (await fetch(apiUrl('/pages/2/parse/result'))).json();
  const bundlePage2 = bundle.pages.find((p) => p.page === 2);
  expect(page2.parse.parseId).toBe(bundlePage2.parseId);
  const page3 = await (await fetch(apiUrl('/pages/3/parse/result'))).json();
  const bundlePage3 = bundle.pages.find((p) => p.page === 3);
  expect(page3.parse.parseId).toBe(bundlePage3.parseId);

  const kept = await getTranslations(docId, 1);
  expect(kept.translations.some((t) => t.sourceText === 'missing-mode keeps local translation')).toBe(true);
  const bundleIds = bundle.pages[0].translations.map((t) => t.id);
  for (const id of bundleIds) {
    expect(kept.translations.some((t) => t.id === id)).toBe(true);
  }

  // 覆盖已有页面：包内页解析 + 绑定译文整体替换（本地独有译文被清除）。
  const overwrite = await postImport(docId, bundle, 'overwrite');
  expect(overwrite.status).toBe(200);
  expect(overwrite.body.mode).toBe('overwrite');
  expect(overwrite.body.writtenPages).toEqual([1, 2, 3]);
  expect(overwrite.body.replacedPages).toEqual([1, 2, 3]);
  expect(overwrite.body.readingPosition).toEqual({ page: 3, zoom: 1.5 });

  const replaced = await getTranslations(docId, 1);
  expect(replaced.translations.some((t) => t.sourceText === 'missing-mode keeps local translation')).toBe(
    false,
  );
  expect(replaced.translations.map((t) => t.id).sort()).toEqual([...bundleIds].sort());
});

test('导入恢复阅读位置与相关资源：清空成果后覆盖导入 → 解析/译文/图片资源/位置全部恢复', async () => {
  const bundle = await exportBundle();
  fs.rmSync(path.join(service.dataDir, 'parses', docId), { recursive: true, force: true });
  fs.rmSync(path.join(service.dataDir, 'translations', docId), { recursive: true, force: true });
  fs.rmSync(path.join(service.dataDir, 'progress', `${docId}.json`), { force: true });

  const applied = await postImport(docId, bundle, 'overwrite');
  expect(applied.status).toBe(200);
  expect(applied.body.writtenPages).toEqual([1, 2, 3]);
  expect(applied.body.translationsWritten).toBe(bundle.pages.reduce((n, p) => n + p.translations.length, 0));
  expect(applied.body.readingPosition).toEqual({ page: 3, zoom: 1.5 });
  expect(await getProgress(docId)).toEqual(expect.objectContaining({ page: 3, zoom: 1.5 }));

  // 相关资源随内容块恢复：第 3 页图片块 data URI 完整。
  const result3 = await (await fetch(apiUrl('/pages/3/parse/result'))).json();
  const image = result3.parse.blocks.find((b) => b.kind === 'image');
  expect(image?.image?.uri).toMatch(/^data:image\//);
  expect(result3.parse.parseId).toBe(bundle.pages.find((p) => p.page === 3).parseId);

  // 绑定译文整体恢复（与包内集合一致）。
  const list1 = await getTranslations(docId, 1);
  expect(list1.parseId).toBe(bundle.pages[0].parseId);
  expect(list1.translations.map((t) => t.id).sort()).toEqual(
    bundle.pages[0].translations.map((t) => t.id).sort(),
  );
});

test('并发保存：导入与在途翻译并发 → 译文串行链不丢不损', async () => {
  const bundle = await exportBundle();
  const page3ParseId = bundle.pages.find((p) => p.page === 3).parseId;

  // 慢翻译在途（延迟远长于导入耗时：导入先完成清空+写入，晚返回的翻译串行链后合并）。
  minimax.setDelay(2000);
  const callsBefore = minimax.chatCalls();
  const pending = postTranslation(docId, 3, {
    parseId: page3ParseId,
    source: { kind: 'selection', text: 'concurrent import selection' },
  });
  await expect.poll(async () => minimax.chatCalls(), { timeout: 5000 }).toBe(callsBefore + 1);

  // 并发覆盖导入（整体替换页解析与译文文件）。
  const applied = await postImport(docId, bundle, 'overwrite');
  expect(applied.status).toBe(200);

  // 在途翻译在导入之后返回：串行链上合并写入，201 且文件完整可用。
  const late = await pending;
  expect(late.status).toBe(201);
  minimax.setDelay(0);

  const list = await getTranslations(docId, 3);
  expect(list.parseId).toBe(page3ParseId);
  expect(list.translations.some((t) => t.sourceText === 'concurrent import selection')).toBe(true);
  // 落盘文件为合法 JSON 且 parseId 绑定一致（串行链未损坏，无丢失更新）。
  const file = path.join(service.dataDir, 'translations', docId, `${page3ParseId}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(record.parseId).toBe(page3ParseId);
  expect(Object.values(record.translations).some((t) => t.sourceText === 'concurrent import selection')).toBe(
    true,
  );
  // 包内第 3 页译文为空：导入后文件仅含并发写入的那一条。
  expect(Object.keys(record.translations)).toHaveLength(1);
  const page1File = path.join(service.dataDir, 'translations', docId, `${bundle.pages[0].parseId}.json`);
  const page1Record = JSON.parse(fs.readFileSync(page1File, 'utf8'));
  expect(Object.keys(page1Record.translations)).toHaveLength(bundle.pages[0].translations.length);
});

/* ---------------- 空书库迁移往返 ---------------- */

test('空书库迁移往返：同内容 PDF + 成果包 → 全部恢复；重复仅补缺零写入', async () => {
  const bundle = await exportBundle();
  const targetDir = path.join(service.dataDir, '..', 'readeva-migrate-target');
  fs.rmSync(targetDir, { recursive: true, force: true });
  const service2 = await startService({ dataDir: targetDir });
  try {
    // 目标书库导入同一 PDF（改名不影响内容身份）。
    const imp = await j(`${service2.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'renamed-copy.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    expect(imp.status).toBe(201);
    expect(imp.body.document.id).toBe(docId); // 文档名不作为身份依据

    const inspect = await j(`${service2.base}/api/documents/${docId}/bundle/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(inspect.status).toBe(200);
    expect(inspect.body.conflicts.conflictPages).toEqual([]);
    expect(inspect.body.conflicts.missingPages).toEqual([1, 2, 3]);

    const applied = await j(`${service2.base}/api/documents/${docId}/bundle/import?mode=overwrite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(applied.status).toBe(200);
    expect(applied.body.writtenPages).toEqual([1, 2, 3]);
    const progress = await j(`${service2.base}/api/documents/${docId}/progress`);
    expect(progress.body.progress).toEqual(expect.objectContaining({ page: 3, zoom: 1.5 }));

    const list1 = await (await fetch(`${service2.base}/api/documents/${docId}/pages/1/translations`)).json();
    expect(list1.parseId).toBe(bundle.pages[0].parseId);
    expect(list1.translations.map((t) => t.id).sort()).toEqual(
      bundle.pages[0].translations.map((t) => t.id).sort(),
    );

    // 重复仅补缺：无缺失页 → 零写入（阅读位置不动、译文不重复）。
    const again = await j(`${service2.base}/api/documents/${docId}/bundle/import?mode=missing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(again.status).toBe(200);
    expect(again.body.writtenPages).toEqual([]);
    expect(again.body.readingPosition).toBeNull();
    const list1Again = await (
      await fetch(`${service2.base}/api/documents/${docId}/pages/1/translations`)
    ).json();
    expect(list1Again.translations.length).toBe(list1.translations.length);
  } finally {
    await stopService(service2);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
});

/* ---------------- 区域译文与布局数据随成果包往返（Issue #36） ---------------- */

test('成果包含区域译文与布局数据；结构非法 400 零写入；导入后图文/归属/译文恢复', async () => {
  // 页 4（布局数据）区域翻译 r1 + r2（不同区域独立键）。
  const page4 = await parsePageAndWait(docId, 4);
  const parseId4 = page4.parseId;
  expect(page4.layout).not.toBeNull();
  expect(
    (await postTranslation(docId, 4, { parseId: parseId4, source: { kind: 'region', regionId: 'r1' } }))
      .status,
  ).toBe(201);
  expect(
    (await postTranslation(docId, 4, { parseId: parseId4, source: { kind: 'region', regionId: 'r2' } }))
      .status,
  ).toBe(201);

  // 导出：页 4 条目包含布局数据、图片区域裁剪资源（块内嵌 + 服务端生成）与区域译文。
  const fresh = await exportBundle();
  const page4Entry = fresh.pages.find((p) => p.page === 4);
  expect(page4Entry).toBeTruthy();
  expect(page4Entry.parse.layout?.regions?.length).toBeGreaterThan(0);
  expect(page4Entry.parse.layout?.textUnits?.length).toBeGreaterThan(0);
  // 无映射图片块的区域 r7：服务端生成的原页裁剪随包携带。
  const bundleR7 = page4Entry.parse.layout.regions.find((r) => r.id === 'r7');
  expect(bundleR7?.crop?.uri).toMatch(/^data:image\/png;base64,/);
  const regionEntries = page4Entry.translations.filter((t) => t.sourceKind === 'region');
  expect(regionEntries.map((t) => t.regionId).sort()).toEqual(['r1', 'r2']);
  for (const entry of regionEntries) {
    expect(entry.sourceKey).toBe(`region:${entry.regionId}`);
    expect(entry.id).toBe(`${entry.sourceKey}|${entry.targetLanguage}`);
    expect(entry.parseId).toBe(parseId4);
  }

  // 结构校验（零写入）：区域译文缺 regionId / regionId 非法 / sourceKey 与区域不一致 → 400。
  const tampered = JSON.parse(JSON.stringify(fresh));
  const t0 = tampered.pages.find((p) => p.page === 4).translations.find((t) => t.sourceKind === 'region');
  const cases = [
    [
      '缺 regionId',
      () => {
        delete t0.regionId;
      },
    ],
    [
      '非法 regionId',
      () => {
        t0.regionId = 'bad id!';
      },
    ],
    [
      'sourceKey 与区域不一致',
      () => {
        t0.sourceKey = 'region:r99';
      },
    ],
  ];
  for (const [label, mutate] of cases) {
    const snapshot = JSON.parse(JSON.stringify(tampered));
    mutate();
    const inspected = await postInspect(docId, tampered);
    expect(inspected.status, label).toBe(400);
    // 恢复后继续下一个用例（t0 引用同一对象，逐项恢复）。
    Object.assign(t0, {
      regionId: snapshot.regionId,
      sourceKey: snapshot.sourceKey,
    });
  }

  // 往返：清除本地页 4 成果（页记录 + 译文文件）后用成果包仅补缺导入 →
  // 布局数据、区域归属、绑定区域译文全部恢复（图文/定位/译文可再次展示）。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-4.json'), { force: true });
  fs.rmSync(path.join(service.dataDir, 'translations', docId, `${parseId4}.json`), { force: true });
  const importRes = await postImport(docId, fresh, 'missing');
  expect(importRes.status).toBe(200);
  expect(importRes.body.writtenPages).toEqual([4]);
  expect(importRes.body.translationsWritten).toBeGreaterThanOrEqual(2);

  const restored = await j(`${service.base}/api/documents/${docId}/pages/4/parse/result`);
  expect(restored.status).toBe(200);
  expect(restored.body.parse.parseId).toBe(parseId4);
  expect(restored.body.parse.layout?.regions?.length).toBeGreaterThan(0);
  // 裁剪资源随包逐字节恢复（导入后不再重新生成）。
  const restoredR7 = restored.body.parse.layout.regions.find((r) => r.id === 'r7');
  expect(restoredR7.crop?.uri).toBe(bundleR7.crop.uri);
  const list4 = await getTranslations(docId, 4);
  expect(list4.parseId).toBe(parseId4);
  const restoredRegions = list4.translations.filter((t) => t.sourceKind === 'region');
  expect(restoredRegions.map((t) => t.regionId).sort()).toEqual(['r1', 'r2']);
});
