import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { readJson } from '../../server/fs-utils.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-key-123';

/**
 * Issue #11 服务级用例（mock Docling/MiniMax 固定结果）：确认删除书库文档及其成果——
 * 删除标记先行（元数据 + 内存同步）、成果逐项落盘核对（副本/页记录+索引/译文/
 * 阅读位置/documents.json 条目）、导入源文件保留、运行中解析/翻译迟到不重建、
 * 未开始任务不派发、删除后端点一律 404、成果包导出/导入 404、重启不恢复、
 * 同内容重新导入为全新空文档。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let docBId;
/** 导入源文件（书库外的临时副本；删除书库文档后必须原样保留）。 */
let sourceCopy;
let parseId1;
let page1Blocks;
/** 删除前导出的成果包（供删除后导出/校验/导入 404 断言）。 */
let bundleA;
/** 运行中迟到场景的文档 id（内容寻址身份，供重启用例核对不恢复）。 */
let docLateParseId;
let docLateTranslateId;
/** 测试期生成的独立 PDF 缓存（内容唯一 → 身份唯一）。 */
const generated = new Map();

async function makePdf(marker, pageCount) {
  if (generated.has(marker)) return generated.get(marker);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i += 1) {
    const page = pdf.addPage([420, 300]);
    page.drawText(`${marker} page ${i + 1}`, { x: 40, y: 220, size: 20, font });
  }
  const bytes = Buffer.from(await pdf.save());
  generated.set(marker, bytes);
  return bytes;
}

function apiUrl(id, suffix = '') {
  return `${service.base}/api/documents/${id}${suffix}`;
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

/** 文档成果落盘路径清单（逐项核对用）。 */
function docPaths(id) {
  const dataDir = service.dataDir;
  return {
    pdf: path.join(dataDir, 'library', `${id}.pdf`),
    parseDir: path.join(dataDir, 'parses', id),
    translationsDir: path.join(dataDir, 'translations', id),
    progressFile: path.join(dataDir, 'progress', `${id}.json`),
    documentsFile: path.join(dataDir, 'documents.json'),
  };
}

async function importPdf(name, bytes) {
  return j(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': name },
    body: bytes,
  });
}

async function parsePageAndWait(doc, page) {
  await fetch(apiUrl(doc, `/pages/${page}/parse`), { method: 'POST' });
  await expect
    .poll(async () => {
      const res = await fetch(apiUrl(doc, `/pages/${page}/parse`));
      return (await res.json()).status;
    })
    .toBe('succeeded');
  const res = await fetch(apiUrl(doc, `/pages/${page}/parse/result`));
  return (await res.json()).parse;
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({ byPage: { 3: PAGE3_DOC } });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
  });

  // 导入源文件：书库外的临时副本（源 PDF 在导入时是复制到书库的，源文件本就不在书库内）。
  sourceCopy = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-source-')),
    'deleted-doc-source.pdf',
  );
  fs.copyFileSync(FIXTURE_A, sourceCopy);

  const impA = await importPdf('deleted-doc.pdf', fs.readFileSync(sourceCopy));
  expect(impA.status).toBe(201);
  docId = impA.body.document.id;

  const impB = await importPdf('sample-b.pdf', fs.readFileSync(FIXTURE_B));
  expect(impB.status).toBe(201);
  docBId = impB.body.document.id;

  // docA：页 1/3 解析 + 页 1 两条译文 + 阅读位置；docB：页 1 解析 + 阅读位置。
  const page1 = await parsePageAndWait(docId, 1);
  parseId1 = page1.parseId;
  page1Blocks = page1.blocks;
  await parsePageAndWait(docId, 3);
  const block = page1Blocks.find((b) => b.kind === 'paragraph');
  expect(
    (
      await j(apiUrl(docId, '/pages/1/translations'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parseId: parseId1, source: { kind: 'block', blockId: block.id } }),
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await j(apiUrl(docId, '/pages/1/translations'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parseId: parseId1,
          source: { kind: 'selection', text: 'delete suite selection' },
        }),
      })
    ).status,
  ).toBe(201);
  await j(apiUrl(docId, '/progress'), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 3, zoom: 1.5 }),
  });

  await parsePageAndWait(docBId, 1);
  await j(apiUrl(docBId, '/progress'), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 2, zoom: 1.25 }),
  });

  // 删除前导出成果包（供删除后 404 断言）。
  const exportRes = await fetch(apiUrl(docId, '/bundle'));
  expect(exportRes.status).toBe(200);
  bundleA = await exportRes.json();
  expect(bundleA.pages.map((p) => p.page)).toEqual([1, 3]);

  // 词典目录（非文档级数据）：删除文档不得误删。
  const dictDir = path.join(service.dataDir, 'dict', 'ecdict');
  fs.mkdirSync(dictDir, { recursive: true });
  fs.writeFileSync(path.join(dictDir, 'ecdict.words.bin'), 'suite-marker');
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
  if (sourceCopy) fs.rmSync(path.dirname(sourceCopy), { recursive: true, force: true });
});

test('删除未知文档 404：零写入（服务级等价于「未发起删除」——不产生任何变更）', async () => {
  const paths = docPaths(docId);
  const before = {
    documents: fs.readFileSync(paths.documentsFile, 'utf8'),
    parses: fs.readdirSync(path.join(service.dataDir, 'parses')).sort(),
    progress: fs.readFileSync(paths.progressFile, 'utf8'),
  };
  const unknown = '0'.repeat(64);
  const res = await j(apiUrl(unknown), { method: 'DELETE' });
  expect(res.status).toBe(404);
  expect(res.body.error).toBe('document not found');
  // 零写入：documents.json 与成果目录无任何变化。
  const after = {
    documents: fs.readFileSync(paths.documentsFile, 'utf8'),
    parses: fs.readdirSync(path.join(service.dataDir, 'parses')).sort(),
    progress: fs.readFileSync(paths.progressFile, 'utf8'),
  };
  expect(after).toEqual(before);
});

test('确认删除：副本/页记录+索引/译文/阅读位置/元数据逐项移除；其他文档与词典目录不受影响', async () => {
  const paths = docPaths(docId);
  const res = await j(apiUrl(docId), { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect(res.body.deleted).toBe(true);
  expect(res.body.id).toBe(docId);
  expect(res.body.warnings).toEqual([]);

  // 文档元数据：书库列表只剩 docB；内存同步（重启前列表即不含已删文档，验收 4）。
  const list = await j(`${service.base}/api/documents`);
  expect(list.status).toBe(200);
  expect(list.body.documents.map((d) => d.id)).toEqual([docBId]);

  // 成果逐项落盘核对（审查靶 1）：书库 PDF 副本、解析目录（页记录 + index.json）、
  // 译文目录（各 parseId 文件）、阅读位置、documents.json 条目全部消失。
  expect(fs.existsSync(paths.pdf)).toBe(false);
  expect(fs.existsSync(paths.parseDir)).toBe(false);
  expect(fs.existsSync(paths.translationsDir)).toBe(false);
  expect(fs.existsSync(paths.progressFile)).toBe(false);
  const documentsOnDisk = readJson(paths.documentsFile, null);
  expect(documentsOnDisk[docId]).toBeUndefined();
  expect(documentsOnDisk[docBId]).toBeTruthy();

  // 词典目录（非文档级）与其他文档目录不受影响（审查靶 2）。
  expect(
    fs.readFileSync(path.join(service.dataDir, 'dict', 'ecdict', 'ecdict.words.bin'), 'utf8'),
  ).toBe('suite-marker');
  expect(fs.existsSync(docPaths(docBId).pdf)).toBe(true);
  expect(fs.existsSync(docPaths(docBId).parseDir)).toBe(true);
  expect(fs.existsSync(docPaths(docBId).progressFile)).toBe(true);
  const docB = await j(apiUrl(docBId));
  expect(docB.status).toBe(200);
  expect(docB.body.document.pageCount).toBe(4);
});

test('删除后既有端点一律 404（文档/文件/进度/解析/译文/会话/阅读位置/成果包）', async () => {
  const jsonHeaders = { 'content-type': 'application/json' };
  const cases = [
    ['GET 文档元数据', () => j(apiUrl(docId))],
    ['GET PDF 副本', () => fetch(apiUrl(docId, '/file'))],
    ['GET 阅读位置', () => j(apiUrl(docId, '/progress'))],
    [
      'PUT 阅读位置',
      () =>
        j(apiUrl(docId, '/progress'), {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({ page: 1, zoom: 1 }),
        }),
    ],
    ['GET 整本解析进度', () => j(apiUrl(docId, '/parse/progress'))],
    ['GET 会话状态', () => j(apiUrl(docId, '/session'))],
    ['POST 页解析请求', () => j(apiUrl(docId, '/pages/1/parse'), { method: 'POST' })],
    ['GET 页解析状态', () => j(apiUrl(docId, '/pages/1/parse'))],
    ['GET 页解析结果', () => j(apiUrl(docId, '/pages/1/parse/result'))],
    ['POST 重新解析', () => j(apiUrl(docId, '/pages/1/reparse'), { method: 'POST' })],
    [
      'PUT 阅读页优先级',
      () =>
        j(apiUrl(docId, '/reading-position'), {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({ page: 1 }),
        }),
    ],
    ['GET 译文', () => j(apiUrl(docId, '/pages/1/translations'))],
    [
      'POST 翻译请求',
      () =>
        j(apiUrl(docId, '/pages/1/translations'), {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            parseId: parseId1,
            source: { kind: 'selection', text: 'after delete' },
          }),
        }),
    ],
    [
      'DELETE 译文',
      () =>
        j(apiUrl(docId, '/pages/1/translations'), {
          method: 'DELETE',
          headers: jsonHeaders,
          body: JSON.stringify({
            parseId: parseId1,
            source: { kind: 'selection', text: 'delete suite selection' },
          }),
        }),
    ],
    ['GET 成果包导出', () => fetch(apiUrl(docId, '/bundle'))],
    [
      'POST 成果包校验',
      () =>
        j(apiUrl(docId, '/bundle/inspect'), {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify(bundleA),
        }),
    ],
    [
      'POST 成果包导入',
      () =>
        j(apiUrl(docId, '/bundle/import?mode=overwrite'), {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify(bundleA),
        }),
    ],
    ['重复删除', () => j(apiUrl(docId), { method: 'DELETE' })],
  ];
  for (const [name, call] of cases) {
    const res = await call();
    expect(res.status, name).toBe(404);
  }
});

test('导入源文件保留：删除书库文档后源 PDF 原样保留（删除语义 = 删除书库副本）', async () => {
  expect(fs.existsSync(sourceCopy)).toBe(true);
  expect(fs.readFileSync(sourceCopy).equals(fs.readFileSync(FIXTURE_A))).toBe(true);
});

test('运行中解析迟到不重建；未开始任务不再派发（页 1 成功/页 2 失败均被丢弃）', async () => {
  docLateParseId = (await importPdf('late-parse.pdf', await makePdf('late-parse', 4)))
    .body.document.id;
  expect(docLateParseId).not.toBe(docId);
  expect(docLateParseId).not.toBe(docBId);

  // 页 2 注入失败：成功与失败两条完成路径都不得在删除后重建成果。计数器跨用例
  // 累积，全部按基线差值断言。
  docling.setConvertDelay(400);
  docling.setFailPages({ 2: 'mock conversion failure after delete' });
  const convertsBefore = docling.convertCalls();
  const resultsBefore = docling.resultCalls();
  await fetch(apiUrl(docLateParseId, '/pages/1/parse'), { method: 'POST' });
  await fetch(apiUrl(docLateParseId, '/pages/2/parse'), { method: 'POST' });
  await fetch(apiUrl(docLateParseId, '/pages/3/parse'), { method: 'POST' });
  // 并发 2：页 1/2 运行中，页 3 排队（未开始）。
  await expect
    .poll(async () => docling.convertCalls() - convertsBefore, { timeout: 5000 })
    .toBe(2);
  const progressBefore = await j(apiUrl(docLateParseId, '/parse/progress'));
  expect(progressBefore.body.pages.find((p) => p.page === 1).status).toBe('running');
  expect(progressBefore.body.pages.find((p) => p.page === 2).status).toBe('running');
  expect(progressBefore.body.pages.find((p) => p.page === 3).status).toBe('queued');

  // 删除（标记先行 + 调度内存态同步清理）：未开始任务（页 3）即刻摘除。
  const del = await j(apiUrl(docLateParseId), { method: 'DELETE' });
  expect(del.status).toBe(200);

  // 等运行中两页完成（服务端已取回转换结果——之后断言才是「迟到返回后」的状态）。
  await expect
    .poll(async () => docling.resultCalls() - resultsBefore, { timeout: 10000 })
    .toBe(2);

  // 运行中结果迟到：不落盘、不建目录（成功与失败都不重建，验收 3）。
  expect(fs.existsSync(docPaths(docLateParseId).parseDir)).toBe(false);
  const result = await j(apiUrl(docLateParseId, '/pages/1/parse/result'));
  expect(result.status).toBe(404);
  // 未开始任务不再派发：转换请求数停在基线 + 2（页 3 从未提交）。
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(docling.convertCalls() - convertsBefore).toBe(2);
  // 书库列表不再包含该文档（内存同步）。
  const list = await j(`${service.base}/api/documents`);
  expect(list.body.documents.map((d) => d.id)).not.toContain(docLateParseId);

  docling.setConvertDelay(0);
  docling.setFailPages(null);
});

test('运行中翻译迟到不落盘：删除后返回 404，不写译文、不建目录', async () => {
  docLateTranslateId = (
    await importPdf('late-translate.pdf', await makePdf('late-translate', 2))
  ).body.document.id;
  const parse = await parsePageAndWait(docLateTranslateId, 1);

  minimax.setDelay(800);
  const callsBefore = minimax.chatCalls();
  const pending = j(apiUrl(docLateTranslateId, '/pages/1/translations'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      parseId: parse.parseId,
      source: { kind: 'selection', text: 'late translation after delete' },
    }),
  });
  await expect.poll(async () => minimax.chatCalls(), { timeout: 5000 }).toBe(callsBefore + 1);

  // 翻译在途时删除文档。
  const del = await j(apiUrl(docLateTranslateId), { method: 'DELETE' });
  expect(del.status).toBe(200);

  // 迟到的翻译响应：文档已删除 → 404，不写入任何译文。
  const late = await pending;
  expect(late.status).toBe(404);
  expect(late.body.error).toBe('document not found');
  expect(fs.existsSync(docPaths(docLateTranslateId).translationsDir)).toBe(false);
  expect((await j(apiUrl(docLateTranslateId, '/pages/1/translations'))).status).toBe(404);
  // 删除后重复删除仍 404。
  expect((await j(apiUrl(docLateTranslateId), { method: 'DELETE' })).status).toBe(404);

  minimax.setDelay(0);
});

test('删除后成果包导出/校验/导入均 404（与 #10 联动）', async () => {
  expect((await fetch(apiUrl(docId, '/bundle'))).status).toBe(404);
  const inspect = await j(apiUrl(docId, '/bundle/inspect'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bundleA),
  });
  expect(inspect.status).toBe(404);
  for (const mode of ['overwrite', 'missing']) {
    const apply = await j(apiUrl(docId, `/bundle/import?mode=${mode}`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bundleA),
    });
    expect(apply.status, `import ${mode}`).toBe(404);
  }
});

test('重启服务不恢复已删除文档：列表、元数据端点与磁盘成果均不回来', async () => {
  const { dataDir, port } = service;
  await stopService(service);
  service = await startService({ dataDir, port: Number(port) });

  // 书库列表只含 docB（documents.json 是唯一持久清单，删除是持久化的，验收 4）。
  const list = await j(`${service.base}/api/documents`);
  expect(list.body.documents.map((d) => d.id)).toEqual([docBId]);

  for (const id of [docId, docLateParseId, docLateTranslateId]) {
    expect((await j(apiUrl(id))).status).toBe(404);
    const paths = docPaths(id);
    expect(fs.existsSync(paths.pdf)).toBe(false);
    expect(fs.existsSync(paths.parseDir)).toBe(false);
    expect(fs.existsSync(paths.translationsDir)).toBe(false);
    expect(fs.existsSync(paths.progressFile)).toBe(false);
    expect(readJson(paths.documentsFile, {})[id]).toBeUndefined();
  }

  // 未删除文档的成果照常保留：docB 页 1 解析与阅读位置重启后直接取回。
  expect((await j(apiUrl(docBId))).status).toBe(200);
  const status = await j(apiUrl(docBId, '/pages/1/parse'));
  expect(status.body.status).toBe('succeeded');
  const progress = await j(apiUrl(docBId, '/progress'));
  expect(progress.body.progress).toEqual(expect.objectContaining({ page: 2, zoom: 1.25 }));
});

test('同内容重新导入为全新空文档：无残留成果（删除确实清干净）', async () => {
  // 与已删文档 docA 相同内容 → 内容寻址身份相同，重新导入为全新文档（201）。
  const reimport = await importPdf('deleted-doc.pdf', fs.readFileSync(FIXTURE_A));
  expect(reimport.status).toBe(201);
  expect(reimport.body.created).toBe(true);
  expect(reimport.body.document.id).toBe(docId);

  // 全新空文档：无残留解析/译文/阅读位置（孤儿文件不存在——删除确实清干净了）。
  const status = await j(apiUrl(docId, '/pages/1/parse'));
  expect(status.body.status).toBe('idle');
  const translations = await j(apiUrl(docId, '/pages/1/translations'));
  expect(translations.body).toEqual({ page: 1, parseId: null, translations: [] });
  const progress = await j(apiUrl(docId, '/progress'));
  expect(progress.body.progress).toEqual({ page: 1, zoom: 1, updatedAt: null });
  expect(fs.existsSync(docPaths(docId).parseDir)).toBe(false);
  expect(fs.existsSync(docPaths(docId).translationsDir)).toBe(false);
  expect(fs.existsSync(docPaths(docId).progressFile)).toBe(false);

  // 清理重导入文档，保持书库终态干净。
  const del = await j(apiUrl(docId), { method: 'DELETE' });
  expect(del.status).toBe(200);
});
