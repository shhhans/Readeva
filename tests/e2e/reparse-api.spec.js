import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const DEFAULT_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-key-123';

/**
 * Issue #9 服务级用例（重新解析与安全替换；mock Docling / mock MiniMax 固定结果）：
 * - 成功替换：新 parseId 整体替换该页解析，旧 parseId 绑定译文文件真删
 *   （translations/<docId>/ 下只剩新 parseId 的文件，重启后仍如此）；
 * - 相同内容重解析（解析身份不变）时绑定译文保留；
 * - 重新解析失败保留原解析及译文（不落盘失败记录，状态端点 reparseFailed 反馈）；
 * - 迟到翻译响应：重新解析替换后旧响应 409、零写入；替换前已入链的旧译文保存
 *   先执行、随后整体清除（与译文文件写链串行）；
 * - 重新解析沿用 #5 调度（并发占满置顶排队；同一页不并发两个解析）；
 * - 未解析页 reparse 等同显式解析请求；参数校验与未配置降级。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;

function translationsUrl(doc, page) {
  return `${service.base}/api/documents/${doc}/pages/${page}/translations`;
}

function translationsDir(doc) {
  return path.join(service.dataDir, 'translations', doc);
}

function translationsFile(doc, parseId) {
  return path.join(translationsDir(doc), `${parseId}.json`);
}

async function postTranslation(doc, page, body) {
  return fetch(translationsUrl(doc, page), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getTranslations(doc, page) {
  const res = await fetch(translationsUrl(doc, page));
  return { status: res.status, body: await res.json() };
}

async function getStatus(doc, page) {
  const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`);
  return { status: res.status, body: await res.json() };
}

async function getResult(doc, page) {
  const res = await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse/result`);
  return { status: res.status, body: await res.json() };
}

async function postReparse(doc, page) {
  return fetch(`${service.base}/api/documents/${doc}/pages/${page}/reparse`, { method: 'POST' });
}

/** 解析指定页并等待成功，返回解析结果（parseId/blocks）。 */
async function parsePageAndWait(doc, page) {
  await fetch(`${service.base}/api/documents/${doc}/pages/${page}/parse`, { method: 'POST' });
  await expect
    .poll(async () => (await getStatus(doc, page)).body.status)
    .toBe('succeeded');
  return (await getResult(doc, page)).body.parse;
}

async function importFixtureA() {
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  expect(res.status).toBe(201);
  return (await res.json()).document;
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
  docId = (await importFixtureA()).id;
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

/* ---------------- 成功替换 ---------------- */

test('重新解析成功：整体替换该页解析，清除旧绑定译文（目录只剩新 parseId 文件）', async () => {
  const page1 = await parsePageAndWait(docId, 1);
  const oldParseId = page1.parseId;
  const block = page1.blocks.find((b) => b.kind === 'paragraph');

  // 建立旧解析绑定译文（块 + 选文），文件落盘。
  const blockRes = await postTranslation(docId, 1, {
    parseId: oldParseId,
    source: { kind: 'block', blockId: block.id },
  });
  expect(blockRes.status).toBe(201);
  const selRes = await postTranslation(docId, 1, {
    parseId: oldParseId,
    source: { kind: 'selection', text: 'replace me selection' },
  });
  expect(selRes.status).toBe(201);
  expect(fs.existsSync(translationsFile(docId, oldParseId))).toBe(true);

  // 用不同 DoclingDocument 重新解析 → 新 parseId。
  const convertsBefore = docling.convertCalls();
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const reparseRes = await postReparse(docId, 1);
  expect(reparseRes.status).toBe(202);
  expect((await reparseRes.json()).reparse).toBe(true);
  await expect
    .poll(async () => (await getStatus(docId, 1)).body.status)
    .toBe('succeeded');
  expect(docling.convertCalls()).toBe(convertsBefore + 1);

  const { body: newStatus } = await getStatus(docId, 1);
  const newParseId = newStatus.parseId;
  expect(newParseId).toBeTruthy();
  expect(newParseId).not.toBe(oldParseId);

  // 结果接口返回新解析（含 page-3 内容块：表格）。
  const { body: resultBody } = await getResult(docId, 1);
  expect(resultBody.parse.parseId).toBe(newParseId);
  expect(resultBody.parse.blocks.some((b) => b.kind === 'table')).toBe(true);

  // 译文视图 = 新 parseId 空态；旧 parseId 文件真删。
  const { body: list } = await getTranslations(docId, 1);
  expect(list.parseId).toBe(newParseId);
  expect(list.translations).toEqual([]);
  expect(fs.existsSync(translationsFile(docId, oldParseId))).toBe(false);

  // 新解析可重新翻译；旧 parseId 的翻译请求 409。
  const stale = await postTranslation(docId, 1, {
    parseId: oldParseId,
    source: { kind: 'block', blockId: block.id },
  });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toBe('page parse has been replaced');

  const fresh = await postTranslation(docId, 1, {
    parseId: newParseId,
    source: { kind: 'selection', text: 'fresh after replace selection' },
  });
  expect(fresh.status).toBe(201);

  // 验收断言（审查靶子 2）：translations/<docId>/ 下只剩新 parseId 的文件。
  expect(fs.readdirSync(translationsDir(docId)).sort()).toEqual([`${newParseId}.json`]);

  // 清除是持久行为：重启服务后新译文恢复、旧译文文件仍不存在。
  const convertsBeforeRestart = docling.convertCalls();
  await stopService(service);
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
    },
    dataDir: service.dataDir,
    port: Number(service.port),
  });
  const { body: listAfterRestart } = await getTranslations(docId, 1);
  expect(listAfterRestart.parseId).toBe(newParseId);
  expect(listAfterRestart.translations.map((t) => t.sourceText)).toEqual([
    'fresh after replace selection',
  ]);
  expect(fs.existsSync(translationsFile(docId, oldParseId))).toBe(false);
  expect(fs.readdirSync(translationsDir(docId)).sort()).toEqual([`${newParseId}.json`]);
  expect(docling.convertCalls()).toBe(convertsBeforeRestart);

  // 清理：删除重解析后建立的译文，保持后续用例状态干净。
  const cleanup = await fetch(translationsUrl(docId, 1), {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      parseId: newParseId,
      source: { kind: 'selection', text: 'fresh after replace selection' },
    }),
  });
  expect(cleanup.status).toBe(200);
  docling.setBehavior(null);
});

/* ---------------- 相同内容重新解析 ---------------- */

test('相同内容重新解析：解析身份不变，绑定译文保留', async () => {
  const page2 = await parsePageAndWait(docId, 2);
  const parseId2 = page2.parseId;
  const created = await postTranslation(docId, 2, {
    parseId: parseId2,
    source: { kind: 'selection', text: 'same content selection' },
  });
  expect(created.status).toBe(201);

  // 相同内容重新解析（无 byPage 覆盖 → 默认文档）：身份不变 → 译文仍有效。
  const convertsBefore = docling.convertCalls();
  docling.setBehavior([{ mode: 'success' }]);
  expect((await postReparse(docId, 2)).status).toBe(202);
  await expect
    .poll(async () => (await getStatus(docId, 2)).body.status)
    .toBe('succeeded');
  const { body: status2 } = await getStatus(docId, 2);
  expect(status2.parseId).toBe(parseId2);
  expect(docling.convertCalls()).toBe(convertsBefore + 1); // 确实重新解析了

  const { body: list } = await getTranslations(docId, 2);
  expect(list.parseId).toBe(parseId2);
  expect(list.translations.map((t) => t.sourceText)).toEqual(['same content selection']);
  expect(fs.existsSync(translationsFile(docId, parseId2))).toBe(true);
  docling.setBehavior(null);
});

/* ---------------- 失败保留 ---------------- */

test('重新解析失败：保留原解析及译文（不落盘失败记录），重试成功后替换', async () => {
  const page3 = await parsePageAndWait(docId, 3);
  const parseId3 = page3.parseId;
  const listBlock = page3.blocks.find((b) => b.kind === 'list');
  const created = await postTranslation(docId, 3, {
    parseId: parseId3,
    source: { kind: 'block', blockId: listBlock.id },
  });
  expect(created.status).toBe(201);

  // 重解析失败（mock 按页失败）：状态端点反馈 failed + reparseFailed + 保留的原 parseId。
  const convertsBefore = docling.convertCalls();
  docling.setFailPages({ 3: 'mock re-parse conversion failure' });
  expect((await postReparse(docId, 3)).status).toBe(202);
  await expect
    .poll(async () => (await getStatus(docId, 3)).body)
    .toMatchObject({ status: 'failed', reparseFailed: true, parseId: parseId3 });
  const { body: failedStatus } = await getStatus(docId, 3);
  expect(failedStatus.error).toContain('mock re-parse conversion failure');
  expect(docling.convertCalls()).toBe(convertsBefore + 1);

  // 原解析与译文完整保留：结果接口/译文接口/落盘记录/译文文件均不变。
  const { body: resultBody } = await getResult(docId, 3);
  expect(resultBody.parse.parseId).toBe(parseId3);
  expect(resultBody.parse.blocks.some((b) => b.kind === 'table')).toBe(true);
  const { body: list } = await getTranslations(docId, 3);
  expect(list.parseId).toBe(parseId3);
  expect(list.translations.map((t) => t.sourceKind)).toEqual(['block']);
  const recordPath = path.join(service.dataDir, 'parses', docId, 'page-3.json');
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  expect(record.status).toBe('succeeded');
  expect(record.parseId).toBe(parseId3);
  expect(fs.existsSync(translationsFile(docId, parseId3))).toBe(true);

  // 失败未写入任何译文文件（重解析后的新 parseId 无文件）。
  const newParseIdAfterFailure = failedStatus.parseId;
  expect(newParseIdAfterFailure).toBe(parseId3);

  // 解除注入后重试重新解析（重试按钮同路径）：成功 → 整体替换并清除旧译文。
  docling.setFailPages({});
  docling.setBehavior([{ mode: 'success', document: DEFAULT_DOC }]);
  expect((await postReparse(docId, 3)).status).toBe(202);
  await expect
    .poll(async () => (await getStatus(docId, 3)).body.status)
    .toBe('succeeded');
  const { body: recovered } = await getStatus(docId, 3);
  expect(recovered.parseId).toBeTruthy();
  expect(recovered.parseId).not.toBe(parseId3);

  const { body: listAfter } = await getTranslations(docId, 3);
  expect(listAfter.parseId).toBe(recovered.parseId);
  expect(listAfter.translations).toEqual([]);
  expect(fs.existsSync(translationsFile(docId, parseId3))).toBe(false);
  docling.setBehavior(null);
});

/* ---------------- 迟到翻译响应 ---------------- */

test('迟到翻译响应：重新解析替换后旧响应 409、零写入', async () => {
  const page4 = await parsePageAndWait(docId, 4);
  const parseId4 = page4.parseId;
  const block = page4.blocks.find((b) => b.kind === 'paragraph');
  const created = await postTranslation(docId, 4, {
    parseId: parseId4,
    source: { kind: 'block', blockId: block.id },
  });
  expect(created.status).toBe(201);
  expect(fs.existsSync(translationsFile(docId, parseId4))).toBe(true);

  // 慢翻译在途（请求已到达上游）→ 重新解析（不同文档 → 新 parseId）。
  const callsBefore = minimax.chatCalls();
  minimax.setDelay(1200);
  const pending = postTranslation(docId, 4, {
    parseId: parseId4,
    source: { kind: 'selection', text: 'late guard selection' },
  });
  await expect
    .poll(async () => minimax.chatCalls(), { timeout: 5000 })
    .toBe(callsBefore + 1);

  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  expect((await postReparse(docId, 4)).status).toBe(202);
  await expect
    .poll(async () => (await getStatus(docId, 4)).body.status)
    .toBe('succeeded');
  const { body: status4 } = await getStatus(docId, 4);
  expect(status4.parseId).not.toBe(parseId4);

  // 迟到的旧翻译响应：409 丢弃，不写入任何解析（新 parseId 无文件、旧文件已清除）。
  const late = await pending;
  expect(late.status).toBe(409);
  expect((await late.json()).error).toBe('page parse replaced during translation');
  expect(minimax.chatCalls()).toBe(callsBefore + 1); // 翻译确实调用了上游
  const { body: list } = await getTranslations(docId, 4);
  expect(list.parseId).toBe(status4.parseId);
  expect(list.translations).toEqual([]);
  expect(fs.existsSync(translationsFile(docId, parseId4))).toBe(false);
  expect(fs.existsSync(translationsFile(docId, status4.parseId))).toBe(false);
  minimax.setDelay(0);
  docling.setBehavior(null);
});

test('写入顺序：替换前已入链的旧译文保存先执行，随后被整体清除（无残留）', async () => {
  const page5 = await parsePageAndWait(docId, 5);
  const parseId5 = page5.parseId;

  // 重解析用不同文档（新 parseId）且转换放慢（替换在翻译响应之后完成）；
  // 翻译响应先返回（旧解析身份下校验通过、201）。
  docling.setConvertDelay(700);
  minimax.setDelay(150);
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const pendingReparse = postReparse(docId, 5);
  const pendingTranslation = postTranslation(docId, 5, {
    parseId: parseId5,
    source: { kind: 'selection', text: 'chain order selection' },
  });

  expect((await pendingTranslation).status).toBe(201); // 旧解析身份下保存成功
  expect((await pendingReparse).status).toBe(202);
  await expect
    .poll(async () => (await getStatus(docId, 5)).body.status)
    .toBe('succeeded');
  const { body: status5 } = await getStatus(docId, 5);
  expect(status5.parseId).not.toBe(parseId5);

  // 替换完成后：旧译文文件被整体清除（保存先入链执行、清除随后），无残留。
  const { body: list } = await getTranslations(docId, 5);
  expect(list.parseId).toBe(status5.parseId);
  expect(list.translations).toEqual([]);
  expect(fs.existsSync(translationsFile(docId, parseId5))).toBe(false);
  expect(fs.readdirSync(translationsDir(docId)).filter((f) => f === `${parseId5}.json`)).toEqual(
    [],
  );
  docling.setConvertDelay(0);
  minimax.setDelay(0);
  docling.setBehavior(null);
});

/* ---------------- 调度语义（沿用 #5） ---------------- */

test('重新解析进行中：状态 running/queued 带 reparse 标记；并发占满时置顶排队', async () => {
  const page6 = await parsePageAndWait(docId, 6);
  const parseId6 = page6.parseId;

  // 进行中：转换放慢后发起重解析，状态 running + reparse:true。
  docling.setConvertDelay(500);
  const res = await postReparse(docId, 6);
  expect(res.status).toBe(202);
  expect(await res.json()).toMatchObject({ status: 'running', reparse: true });
  const { body: runningStatus } = await getStatus(docId, 6);
  expect(runningStatus).toMatchObject({ status: 'running', reparse: true });
  await expect
    .poll(async () => (await getStatus(docId, 6)).body.status)
    .toBe('succeeded');
  docling.setConvertDelay(0);

  // 并发占满：两个显式解析占槽后重解析置顶排队（queuePosition 0 + reparse:true）。
  const convertsBeforeQueue = docling.convertCalls();
  docling.setConvertDelay(600);
  const p7 = await fetch(`${service.base}/api/documents/${docId}/pages/7/parse`, {
    method: 'POST',
  });
  expect(p7.status).toBe(202);
  const p8 = await fetch(`${service.base}/api/documents/${docId}/pages/8/parse`, {
    method: 'POST',
  });
  expect(p8.status).toBe(202);
  const queuedRes = await postReparse(docId, 6);
  expect(queuedRes.status).toBe(202);
  expect(await queuedRes.json()).toMatchObject({ status: 'queued', reparse: true });
  const { body: queuedStatus } = await getStatus(docId, 6);
  expect(queuedStatus).toMatchObject({
    status: 'queued',
    reparse: true,
    queuePosition: 0,
  });

  // 全部完成：三页各恰好一次转换（重解析复用同一调度路径，并发未被绕过）。
  docling.setConvertDelay(0);
  await expect
    .poll(async () => {
      const statuses = await Promise.all(
        [6, 7, 8].map(async (p) => (await getStatus(docId, p)).body.status),
      );
      return statuses.every((s) => s === 'succeeded') ? 'all-succeeded' : statuses.join(',');
    })
    .toBe('all-succeeded');
  for (const p of [6, 7, 8]) {
    const { body } = await getResult(docId, p);
    expect(body.parse.parseId).toBeTruthy();
  }
  expect(docling.convertCalls()).toBe(convertsBeforeQueue + 3);
});

test('未解析页 reparse 等同显式解析请求（无替换语义）；参数校验', async () => {
  const unknownId = '0'.repeat(64);
  const unknownDoc = await postReparse(unknownId, 1);
  expect(unknownDoc.status).toBe(404);
  const badPage = await postReparse(docId, 9);
  expect(badPage.status).toBe(400);
  expect((await badPage.json()).error).toBeTruthy();
  const badPageGet = await fetch(`${service.base}/api/documents/${docId}/pages/9/parse`);
  expect(badPageGet.status).toBe(400);

  // 未解析页（新文档 sample-b 第 2 页）：reparse 走普通解析链路。
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-b.pdf' },
    body: fs.readFileSync(path.resolve('tests/fixtures/sample-b.pdf')),
  });
  const docB = (await res.json()).document;
  const reparseRes = await postReparse(docB.id, 2);
  expect(reparseRes.status).toBe(202);
  expect(await reparseRes.json()).toMatchObject({ reparse: false });
  await expect
    .poll(async () => (await getStatus(docB.id, 2)).body.status)
    .toBe('succeeded');
  const { body: resultBody } = await getResult(docB.id, 2);
  const docBParseId = resultBody.parse.parseId;
  expect(docBParseId).toBeTruthy();
  // 无旧解析可替换：无任何译文文件（目录不存在或为空）。
  const docBDir = translationsDir(docB.id);
  expect(!fs.existsSync(docBDir) || fs.readdirSync(docBDir).length === 0).toBe(true);
  expect(fs.existsSync(translationsFile(docB.id, docBParseId))).toBe(false);
});

test('未配置解析服务：重新解析 503', async () => {
  const localService = await startService({ env: { READEVA_DOCLING_URL: '' } });
  try {
    const res = await fetch(`${localService.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    const localDocId = (await res.json()).document.id;
    const reparseRes = await fetch(
      `${localService.base}/api/documents/${localDocId}/pages/1/reparse`,
      { method: 'POST' },
    );
    expect(reparseRes.status).toBe(503);
    expect((await reparseRes.json()).error).toBe('docling service not configured');
  } finally {
    await stopService(localService);
  }
});
