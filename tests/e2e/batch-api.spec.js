import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');
const TEST_KEY = 'test-minimax-key';

/**
 * Issue #36 批量重新解析（服务接口，mock Docling 固定结果）：
 *
 * - 「仅解析失败页」：严格选择运行失败且**没有任何解析结果**的页——保留旧成果
 *   的失败页（重解析失败 → 记录仍 succeeded）不在范围，尚未解析页继续正常调度；
 * - 「全部重新解析」：当前页优先调度，逐页新解析成功后整体替换解析并清除绑定
 *   旧译文，失败保留旧成果；完成数量与失败页数可从进度接口观察（batch 字段）；
 * - 延迟翻译响应不得写入替换后的新解析（延迟结果身份）。
 *
 * 全部断言基于 mock 记录的真实提交顺序与公开接口，不断言内部调用顺序。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;

function base() {
  return service.base;
}

async function importFixtureA() {
  const res = await fetch(`${base()}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  expect(res.status).toBe(201);
  return (await res.json()).document;
}

async function parsePageAndWait(page) {
  await fetch(`${base()}/api/documents/${docId}/pages/${page}/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const res = await fetch(`${base()}/api/documents/${docId}/pages/${page}/parse`);
      return (await res.json()).status;
    })
    .toBe('succeeded');
  const res = await fetch(`${base()}/api/documents/${docId}/pages/${page}/parse/result`);
  return (await res.json()).parse;
}

async function postParse(page) {
  return fetch(`${base()}/api/documents/${docId}/pages/${page}/parse`, { method: 'POST' });
}

async function getStatus(page) {
  const res = await fetch(`${base()}/api/documents/${docId}/pages/${page}/parse`);
  return res.json();
}

async function postRetryFailed(body) {
  return fetch(`${base()}/api/documents/${docId}/parse/retry-failed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

async function postReparseAll(body) {
  return fetch(`${base()}/api/documents/${docId}/parse/reparse-all`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

async function getProgress() {
  const res = await fetch(`${base()}/api/documents/${docId}/parse/progress`);
  return res.json();
}

/** mock 转换提交的页码顺序（按提交时间）。 */
function convertPageOrder() {
  return docling.requests
    .filter((r) => r.kind === 'convert')
    .map((r) => Number(/page-(\d+)\.pdf$/.exec(r.filename)?.[1] ?? 0));
}

test.beforeAll(async () => {
  minimax = await startMockMinimax();
  docling = await startMockDocling({ pollsBeforeDone: 1 });
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_PARSE_CONCURRENCY: '1',
    },
  });
  const doc = await importFixtureA();
  docId = doc.id;
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

test('仅解析失败页：严格选择运行失败且无任何解析结果的页', async () => {
  // 页 1/2/4 正常解析成功；页 3 运行失败（无任何解析结果）；
  // 页 5 保留旧成果的失败页（重解析失败 → 记录仍 succeeded）；页 6 尚未解析。
  await parsePageAndWait(1);
  await parsePageAndWait(2);
  await parsePageAndWait(4);
  const page5 = await parsePageAndWait(5);
  docling.setFailPages({ 3: 'boom: page 3 conversion failed' });
  await postParse(3);
  await expect.poll(async () => (await getStatus(3)).status).toBe('failed');
  docling.setFailPages({});
  docling.setFailPages({ 5: 'boom: reparse failed' });
  await fetch(`${base()}/api/documents/${docId}/pages/5/reparse`, { method: 'POST' });
  await expect.poll(async () => (await getStatus(5)).reparseFailed ?? false).toBe(true);
  docling.setFailPages({});
  const convertsBefore = docling.convertCalls();

  // 仅解析失败页：只选中页 3（运行失败且无结果）；页 5（保留旧成果）与页 6（未解析）不在范围。
  const res = await postRetryFailed({});
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.documentId).toBe(docId);
  expect(body.pageCount).toBe(8);
  expect(body.retriedPages).toEqual([3]);
  expect(body.batch).toMatchObject({ kind: 'retry-failed', total: 1, completed: 0, failed: 0 });

  // 重试页 3（且仅页 3）被提交转换；其余页零新增转换。
  await expect.poll(async () => docling.convertCalls()).toBe(convertsBefore + 1);
  expect(convertPageOrder().at(-1)).toBe(3);

  // 重试完成后：页 3 成功；批量进度 done（completed 1 / failed 0）。
  await expect.poll(async () => (await getStatus(3)).status).toBe('succeeded');
  const progress = await getProgress();
  expect(progress.batch).toMatchObject({
    kind: 'retry-failed',
    total: 1,
    completed: 1,
    failed: 0,
    done: true,
  });

  // 保留旧成果的失败页（页 5）原成果不动：parseId 不变，仍是 succeeded 记录。
  const page5After = await getStatus(5);
  expect(page5After.status).toBe('failed'); // 重解析失败反馈仍在（内存）
  expect(page5After.reparseFailed).toBe(true);
  expect(page5After.parseId).toBe(page5.parseId);
  const resultRes = await fetch(`${base()}/api/documents/${docId}/pages/5/parse/result`);
  expect((await resultRes.json()).parse.parseId).toBe(page5.parseId);
});

test('仅解析失败页：失败页置顶重试，尚未解析页继续正常调度', async () => {
  // 承接上一用例：页 1-5 均已成功；页 6 运行失败（无结果），页 7/8 尚未解析。
  docling.setFailPages({ 6: 'boom: page 6 failed' });
  await postParse(6);
  await expect.poll(async () => (await getStatus(6)).status).toBe('failed');
  docling.setFailPages({});
  const convertsBefore = docling.convertCalls();
  await fetch(`${base()}/api/documents/${docId}/reading-position`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 7 }),
  });
  // 等待当前页（第 7 页）进入运行中：重试插入不应干扰进行中页。
  await expect.poll(async () => (await getStatus(7)).status).toBe('running');

  // 仅解析失败页（当前页 7）：失败页 6 置顶重试，尚未解析页 8 继续正常调度。
  const res = await postRetryFailed({ page: 7 });
  expect(res.status).toBe(200);
  expect((await res.json()).retriedPages).toEqual([6]);

  // 提交顺序：当前页 7 先行（阅读位置调度），失败页 6 置顶重试，随后尚未解析页 8
  // 继续正常调度（重试不取代既有队列）。
  await expect.poll(async () => docling.convertCalls(), { timeout: 20000 }).toBe(convertsBefore + 3);
  expect(convertPageOrder().slice(convertsBefore)).toEqual([7, 6, 8]);
  await expect.poll(async () => (await getProgress()).succeeded, { timeout: 20000 }).toBe(8);
});

test('全部重新解析：当前页优先调度，逐页替换并清除绑定旧译文', async () => {
  // 整本已解析成功（上一用例 8/8）；页 1 已有绑定译文（块 + 区域都需要布局数据，
  // 此处以块译文验证替换清除语义；区域译文随同一 parseId 文件清除，由区域用例覆盖）。
  const page1 = await parsePageAndWait(1); // reused: 结果取回
  const translateRes = await fetch(`${base()}/api/documents/${docId}/pages/1/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      parseId: page1.parseId,
      source: { kind: 'block', blockId: page1.blocks.find((b) => b.kind === 'paragraph').id },
    }),
  });
  expect([200, 201]).toContain(translateRes.status);
  const oldParseId = page1.parseId;
  expect(fs.existsSync(path.join(service.dataDir, 'translations', docId, `${oldParseId}.json`))).toBe(true);

  // 全部重新解析（当前页 3）：重解析期间统一返回不同内容（page-3 fixture）→ parseId 变化。
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const convertsBefore = docling.convertCalls();
  const res = await postReparseAll({ page: 3 });
  expect(res.status).toBe(202);
  const body = await res.json();
  expect(body.scheduled).toBe(8);
  expect(body.batch).toMatchObject({ kind: 'reparse-all', total: 8, completed: 0, failed: 0 });

  // 当前页优先：提交顺序 3 → 4..8 → 1 → 2（并发 1，严格按优先队列）。
  await expect.poll(async () => docling.convertCalls(), { timeout: 20000 }).toBe(convertsBefore + 8);
  expect(convertPageOrder().slice(convertsBefore)).toEqual([3, 4, 5, 6, 7, 8, 1, 2]);

  // 全部完成后批量进度：completed 8 / failed 0 / done。
  await expect
    .poll(async () => (await getProgress()).batch, { timeout: 20000 })
    .toMatchObject({ kind: 'reparse-all', total: 8, completed: 8, failed: 0, done: true });

  // 页 1 解析身份已替换（新内容）；旧 parseId 绑定译文文件被清除（真删）。
  const page1After = await parsePageAndWait(1);
  expect(page1After.parseId).not.toBe(oldParseId);
  expect(fs.existsSync(path.join(service.dataDir, 'translations', docId, `${oldParseId}.json`))).toBe(false);
  const listRes = await fetch(`${base()}/api/documents/${docId}/pages/1/translations`);
  const list = await listRes.json();
  expect(list.parseId).toBe(page1After.parseId);
  expect(list.translations).toEqual([]);

  docling.setBehavior(null);
});

test('全部重新解析：失败保留旧成果，批量失败页数可见', async () => {
  // 上一用例后整本 8/8（新内容）。页 5 重解析失败 → 旧成果保留。
  const page5 = await parsePageAndWait(5);
  docling.setFailPages({ 5: 'boom: batch reparse failed' });
  const convertsBefore = docling.convertCalls();
  const res = await postReparseAll({ page: 1 });
  expect(res.status).toBe(202);
  await expect.poll(async () => docling.convertCalls(), { timeout: 20000 }).toBe(convertsBefore + 8);
  await expect
    .poll(async () => (await getProgress()).batch, { timeout: 20000 })
    .toMatchObject({ kind: 'reparse-all', total: 8, completed: 7, failed: 1, done: true });

  // 页 5：旧解析成果完整保留（记录仍 succeeded、结果可取回、parseId 不变）；
  // 状态端点反馈 failed + reparseFailed + 保留的原 parseId。
  const status = await getStatus(5);
  expect(status.status).toBe('failed');
  expect(status.reparseFailed).toBe(true);
  expect(status.parseId).toBe(page5.parseId);
  const resultRes = await fetch(`${base()}/api/documents/${docId}/pages/5/parse/result`);
  expect((await resultRes.json()).parse.parseId).toBe(page5.parseId);
  // 其余页正常替换（页 6 parseId 来自新内容）。
  const page6 = await parsePageAndWait(6);
  expect(page6.parseId).not.toBe(page5.parseId);

  // 解除失败注入后再次全部重新解析：页 5 成功替换（旧成果可升级）。
  docling.setFailPages({});
  const converts2 = docling.convertCalls();
  await postReparseAll({ page: 1 });
  await expect.poll(async () => docling.convertCalls(), { timeout: 20000 }).toBe(converts2 + 8);
  await expect
    .poll(async () => (await getProgress()).batch, { timeout: 20000 })
    .toMatchObject({ completed: 8, failed: 0, done: true });
  const page5After = await getStatus(5);
  expect(page5After.status).toBe('succeeded');
  docling.setBehavior(null);
});

test('延迟翻译响应不得写入全部重新解析替换后的新解析', async () => {
  // 上一用例后整本为 default 内容；重解析期间改用不同内容（page-3 fixture）→ parseId 变化。
  const page2 = await parsePageAndWait(2);
  const blockId = page2.blocks.find((b) => b.kind === 'paragraph').id;
  const callsBefore = minimax.chatCalls();
  // 慢翻译（12s > 整本重解析耗时）：响应迟到时页 2 已被替换。
  minimax.setDelay(12_000);
  const pending = fetch(`${base()}/api/documents/${docId}/pages/2/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parseId: page2.parseId, source: { kind: 'block', blockId } }),
  });
  await expect.poll(async () => minimax.chatCalls(), { timeout: 5000 }).toBe(callsBefore + 1);

  // 翻译在途期间全部重新解析（当前页 1）：页 2 被替换（新 parseId）。
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const convertsBefore = docling.convertCalls();
  await postReparseAll({ page: 1 });
  await expect.poll(async () => docling.convertCalls(), { timeout: 30000 }).toBe(convertsBefore + 8);
  // 等待页 2 确实被替换（批量调度按优先级逐页进行）。
  await expect
    .poll(
      async () => {
        const res = await fetch(`${base()}/api/documents/${docId}/pages/2/parse/result`);
        return (await res.json()).parse.parseId;
      },
      { timeout: 30000 },
    )
    .not.toBe(page2.parseId);

  // 迟到响应：409（解析已替换），不写入新解析（零写入）。
  const late = await pending;
  expect(late.status).toBe(409);
  expect((await late.json()).error).toBe('page parse replaced during translation');
  const listRes = await fetch(`${base()}/api/documents/${docId}/pages/2/translations`);
  expect((await listRes.json()).translations).toEqual([]);

  minimax.setDelay(0);
  docling.setBehavior(null);
});

test('全部重新解析：解析身份不变（相同内容）时绑定译文保留（#36 AC9 与既有 #9 约定一致）', async () => {
  // 上一用例后整本记录为 PAGE3 内容；重解析仍返回同内容（behavior PAGE3_DOC）→
  // 各页 parseId 均不变。页 3 翻译一个块后全部重新解析：绑定译文保留（复用语义，
  // 无“旧身份”可清）；替换清除语义由“内容变化”用例覆盖（上方）。
  docling.setBehavior([{ mode: 'success', document: PAGE3_DOC }]);
  const page1 = await parsePageAndWait(1); // 重解析前基线（重解析后应为同一身份）
  const page3 = await parsePageAndWait(3);
  const blockId = page3.blocks.find((b) => b.kind === 'paragraph').id;
  const created = await fetch(`${base()}/api/documents/${docId}/pages/3/translations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parseId: page3.parseId, source: { kind: 'block', blockId } }),
  });
  expect(created.status).toBe(201);
  const translateRes = await created.json();

  const convertsBefore = docling.convertCalls();
  const res = await postReparseAll({ page: 1 });
  expect(res.status).toBe(202);
  await expect.poll(async () => docling.convertCalls(), { timeout: 30000 }).toBe(convertsBefore + 8);
  await expect
    .poll(async () => (await getProgress()).batch, { timeout: 30000 })
    .toMatchObject({ kind: 'reparse-all', total: 8, completed: 8, failed: 0, done: true });

  // 页 3：解析身份不变 → 绑定译文原样保留（复用语义，无“旧身份”可清）。
  const status3 = await getStatus(3);
  expect(status3.status).toBe('succeeded');
  expect(status3.parseId).toBe(page3.parseId);
  const list3 = await (await fetch(`${base()}/api/documents/${docId}/pages/3/translations`)).json();
  expect(list3.parseId).toBe(page3.parseId);
  expect(list3.translations.some((t) => t.id === translateRes.translation.id)).toBe(true);
  expect(fs.existsSync(path.join(service.dataDir, 'translations', docId, `${page3.parseId}.json`))).toBe(
    true,
  );

  // 对照：整本重解析后每页解析身份均与重解析前一致（相同内容 → 身份不变）。
  const status1 = await getStatus(1);
  expect(status1.parseId).toBe(page1.parseId);
  docling.setBehavior(null);
});

test('批量进行中上报阅读位置：选中失败页全部执行，未解析页正常调度，进度最终 done', async () => {
  // 造两个真实失败页：外部删除页 2/6 记录（回退为未开始）→ 注入失败重新解析。
  docling.setFailPages({ 2: 'boom 2', 6: 'boom 6' });
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-2.json'), { force: true });
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-6.json'), { force: true });
  await postParse(2);
  await expect.poll(async () => (await getStatus(2)).status).toBe('failed');
  await postParse(6);
  await expect.poll(async () => (await getStatus(6)).status).toBe('failed');
  docling.setFailPages({});
  // 造一个未解析页：外部删除页 8 记录（无落盘记录 → 未开始，继续正常调度）。
  fs.rmSync(path.join(service.dataDir, 'parses', docId, 'page-8.json'), { force: true });
  const convertsBefore = docling.convertCalls();

  // 仅解析失败页（并发 1）：首个失败页置顶派发，另一页排队（未派发窗口）。
  const res = await postRetryFailed({ page: 1 });
  expect(res.status).toBe(200);
  const retriedPages = (await res.json()).retriedPages;
  expect(retriedPages.sort()).toEqual([2, 6]);
  const firstRetried = retriedPages[0] === 2 ? 6 : 2;
  await expect.poll(async () => (await getStatus(firstRetried)).status, { timeout: 15000 }).toBe('running');

  // 批量进行中上报阅读位置（确定性回归，Spec B1）：
  // 排队中的失败页不得被队列重建过滤/清除置顶 —— 所有选中失败页仍执行，
  // 未解析页正常调度，批量进度最终 done。
  await fetch(`${base()}/api/documents/${docId}/reading-position`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page: 8 }),
  });

  await expect.poll(async () => docling.convertCalls(), { timeout: 30000 }).toBe(convertsBefore + 3); // 两个失败页重试 + 页 8 正常调度
  const submitted = new Set(convertPageOrder().slice(convertsBefore));
  expect(submitted.has(2), `页 2 被重排丢弃: ${[...submitted]}`).toBe(true);
  expect(submitted.has(6), `页 6 被重排丢弃: ${[...submitted]}`).toBe(true);
  expect(submitted.has(8), `页 8 未被调度: ${[...submitted]}`).toBe(true);
  await expect
    .poll(async () => (await getProgress()).batch, { timeout: 30000 })
    .toMatchObject({ kind: 'retry-failed', total: 2, completed: 2, failed: 0, done: true });
  await expect.poll(async () => (await getStatus(2)).status).toBe('succeeded');
  await expect.poll(async () => (await getStatus(6)).status).toBe('succeeded');
  await expect.poll(async () => (await getStatus(8)).status).toBe('succeeded');
});

test('批量接口参数校验：未知文档 404 / 未配置解析服务 503 / 非法页码 400', async () => {
  // 未知文档。
  const unknown = '0'.repeat(64);
  const unknownRetry = await fetch(`${base()}/api/documents/${unknown}/parse/retry-failed`, {
    method: 'POST',
  });
  expect(unknownRetry.status).toBe(404);
  const unknownAll = await fetch(`${base()}/api/documents/${unknown}/parse/reparse-all`, {
    method: 'POST',
  });
  expect(unknownAll.status).toBe(404);
  // 非法页码。
  const badPage = await postRetryFailed({ page: 99 });
  expect(badPage.status).toBe(400);
  const badPageAll = await postReparseAll({ page: 0 });
  expect(badPageAll.status).toBe(400);
  // 未配置解析服务（独立服务实例）。
  const localService = await startService({ env: { READEVA_DOCLING_URL: '' } });
  try {
    const importRes = await fetch(`${localService.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    const localDoc = (await importRes.json()).document;
    const retry = await fetch(`${localService.base}/api/documents/${localDoc.id}/parse/retry-failed`, {
      method: 'POST',
    });
    expect(retry.status).toBe(503);
    const all = await fetch(`${localService.base}/api/documents/${localDoc.id}/parse/reparse-all`, {
      method: 'POST',
    });
    expect(all.status).toBe(503);
  } finally {
    await stopService(localService);
  }
});
