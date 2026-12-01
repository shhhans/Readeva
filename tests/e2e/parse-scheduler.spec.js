import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { waitPortReleased } from '../../scripts/lib/proc.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_B = path.resolve('tests/fixtures/sample-b.pdf');

// 服务级用例覆盖 Issue #5 验收 5 条：优先级、跳页重排、闲置补全、失败隔离与重试。
// 每个用例使用独立的服务进程与 mock：队列是内存态，隔离后顺序断言才确定。
test.describe.configure({ mode: 'serial' });

let mock;
let service;

test.afterEach(async () => {
  if (service) await stopService(service);
  if (mock) await mock.close();
  service = undefined;
  mock = undefined;
});

/** 启动独立服务 + mock Docling（默认高轮询频率与串行并发，保证顺序确定性）。 */
async function setup({ mockOptions = {}, env = {} } = {}) {
  mock = await startMockDocling(mockOptions);
  service = await startService({
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_DOCLING_POLL_INTERVAL_MS: '30',
      READEVA_PARSE_CONCURRENCY: '1',
      ...env,
    },
  });
}

async function importFixtureA(request) {
  const res = await request.post(`${service.base}/api/documents/import`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    data: fs.readFileSync(FIXTURE_A),
  });
  expect(res.status()).toBe(201);
  const { document } = await res.json();
  expect(document.pageCount).toBe(8);
  return document;
}

const putReadingPosition = (request, docId, page) =>
  request.put(`${service.base}/api/documents/${docId}/reading-position`, { data: { page } });

async function getProgress(request, docId) {
  const res = await request.get(`${service.base}/api/documents/${docId}/parse/progress`);
  expect(res.status()).toBe(200);
  return res.json();
}

/** mock 记录的真实单页提交顺序（审查靶子 8：断言看实际请求顺序）。 */
const convertSeq = () => mock.requests.filter((r) => r.kind === 'convert').map((r) => r.filename);

const waitFor = (fn, timeout = 20000) => expect.poll(fn, { timeout, intervals: [100, 200, 500] });

/** 端口 8s 内未释放 → 显式失败，不静默继续/以 `aborted` 误导（Issue #41 第 11 项）。 */
async function expectPortReleased(stopped) {
  const started = Date.now();
  const released = await waitPortReleased(Number(stopped.port), '/api/health');
  if (!released) {
    throw new Error(
      `端口 ${stopped.port} 在 ${Date.now() - started}ms 内仍未释放（waitPortReleased 上限 8000ms）`,
    );
  }
}

test('阅读位置更新：当前页立即解析，后续页优先排队，前置页降级', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  const put = await putReadingPosition(request, doc.id, 3);
  expect(put.status()).toBe(200);
  const { scheduled, progress } = await put.json();
  expect(scheduled).toBe(true);

  // 第 3 页（当前页）立即开始；4-8（后续页）按阅读顺序排队；1-2（前置页）降级到队尾。
  expect(progress).toMatchObject({ total: 8, succeeded: 0, failed: 0 });
  expect(progress.pages[2]).toMatchObject({ page: 3, status: 'running' });
  expect(progress.pages.slice(3).map((p) => p.status)).toEqual([
    'queued',
    'queued',
    'queued',
    'queued',
    'queued',
  ]);
  expect(progress.pages.slice(3).map((p) => p.page)).toEqual([4, 5, 6, 7, 8]);
  expect(progress.pages.slice(3).map((p) => p.queuePosition)).toEqual([0, 1, 2, 3, 4]);
  expect(progress.pages.slice(0, 2).map((p) => p.status)).toEqual(['queued', 'queued']);
  expect(progress.pages.slice(0, 2).map((p) => p.queuePosition)).toEqual([5, 6]);

  // mock 实际提交顺序：当前页 → 后续页（3 → 4 → 5），降级的前置页尚未开始。
  await waitFor(() => convertSeq().length).toBeGreaterThanOrEqual(3);
  expect(convertSeq().slice(0, 3)).toEqual(['page-3.pdf', 'page-4.pdf', 'page-5.pdf']);
  const later = await getProgress(request, doc.id);
  expect(later.pages.slice(0, 2).map((p) => p.status)).toEqual(['queued', 'queued']);
  expect(convertSeq().filter((f) => f === 'page-1.pdf' || f === 'page-2.pdf')).toEqual([]);
});

test('跳页后重排未开始任务：新位置及其后续优先，其余降级到队尾', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 2); // 第 2 页开始，队列 [3..8, 1]
  // 跳到第 6 页：未开始任务重排为 [6,7,8,1,3,4,5]（第 2 页已在运行，不动）。
  const put = await putReadingPosition(request, doc.id, 6);
  expect(put.status()).toBe(200);
  const { progress } = await put.json();
  // pages 数组按页码序返回；队列顺序按 queuePosition 排序后断言。
  const queuedPages = progress.pages
    .filter((p) => p.status === 'queued')
    .sort((a, b) => a.queuePosition - b.queuePosition)
    .map((p) => p.page);
  expect(queuedPages).toEqual([6, 7, 8, 1, 3, 4, 5]);
  expect(progress.pages.find((p) => p.page === 2).status).toBe('running');

  await waitFor(() => convertSeq().length).toBe(8);
  expect(convertSeq()).toEqual([
    'page-2.pdf',
    'page-6.pdf',
    'page-7.pdf',
    'page-8.pdf',
    'page-1.pdf',
    'page-3.pdf',
    'page-4.pdf',
    'page-5.pdf',
  ]);
});

test('闲置补全：剩余未解析页全部解析，已完成页直接复用不重新解析', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1);
  // 后台补全整本：无需其他任何请求，全部页解析完成。
  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  const snap = await getProgress(request, doc.id);
  expect(snap).toMatchObject({
    succeeded: 8,
    failed: 0,
    running: 0,
    queued: 0,
    idle: 0,
    total: 8,
  });
  for (const page of snap.pages) {
    expect(page.parseId).toMatch(/^[0-9a-f]{64}$/);
  }

  // 已完成页复用：POST 解析请求返回 reused:true，且解析服务零新增转换。
  const before = mock.convertCalls();
  const res = await request.post(`${service.base}/api/documents/${doc.id}/pages/5/parse`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ page: 5, status: 'succeeded', reused: true });
  expect(mock.convertCalls()).toBe(before);
});

test('失败页不阻塞队列：其他页继续处理，失败原因可查询，不自动重试', async ({ request }) => {
  await setup({ mockOptions: { failPages: { 4: 'mock page 4 conversion failed' } } });
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1);
  await waitFor(async () => {
    const s = await getProgress(request, doc.id);
    return s.succeeded + s.failed;
  }).toBe(8);
  const snap = await getProgress(request, doc.id);
  expect(snap.succeeded).toBe(7);
  expect(snap.failed).toBe(1);

  // 失败页：状态 failed 且带原因；无结果可取回。
  const failed = snap.pages.find((p) => p.page === 4);
  expect(failed).toMatchObject({ page: 4, status: 'failed' });
  expect(failed.error).toContain('mock page 4 conversion failed');
  const result = await request.get(`${service.base}/api/documents/${doc.id}/pages/4/parse/result`);
  expect(result.status()).toBe(404);

  // 失败之后的页继续完成（失败不阻塞），失败页不自动重试。
  expect(snap.pages.filter((p) => p.page > 4).every((p) => p.status === 'succeeded')).toBe(true);
  const calls = mock.convertCalls();
  expect(calls).toBe(8); // 7 成功 + 1 失败，恰好每页一次
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(mock.convertCalls()).toBe(calls);

  // 单页状态端点同样可见失败原因。
  const status = await (await request.get(`${service.base}/api/documents/${doc.id}/pages/4/parse`)).json();
  expect(status).toMatchObject({ page: 4, status: 'failed' });
  expect(status.error).toContain('mock page 4 conversion failed');
});

test('失败页显式重试：仅重跑该页，成功后替换失败记录', async ({ request }) => {
  await setup({ mockOptions: { failPages: { 4: 'mock page 4 conversion failed' } } });
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1);
  await waitFor(async () => {
    const s = await getProgress(request, doc.id);
    return s.succeeded + s.failed;
  }).toBe(8);
  expect(mock.convertCalls()).toBe(8);

  // 解除失败注入后显式重试：请求被接受并立即开始（队列已空、并发空闲）。
  mock.setFailPages({});
  const retry = await request.post(`${service.base}/api/documents/${doc.id}/pages/4/parse`);
  expect(retry.status()).toBe(202);
  expect(await retry.json()).toMatchObject({ page: 4, status: 'running' });

  await waitFor(async () => (await getProgress(request, doc.id)).pages[3].status).toBe('succeeded');
  const snap = await getProgress(request, doc.id);
  expect(snap.succeeded).toBe(8);
  expect(snap.failed).toBe(0);
  // 只新增第 4 页那一次转换：其他页结果不受影响。
  expect(mock.convertCalls()).toBe(9);
  const result = await (
    await request.get(`${service.base}/api/documents/${doc.id}/pages/4/parse/result`)
  ).json();
  expect(result.parse.parseId).toMatch(/^[0-9a-f]{64}$/);
});

test('显式解析请求优先于队列：并发占满时排队且置于队首', async ({ request }) => {
  // 拉长单页解析耗时，保证显式请求落在第 1 页解析期间（并发 1 已占满）。
  await setup({ env: { READEVA_DOCLING_POLL_INTERVAL_MS: '200' } });
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1); // 第 1 页运行中，2-8 排队
  const post = await request.post(`${service.base}/api/documents/${doc.id}/pages/5/parse`);
  expect(post.status()).toBe(202);
  expect(await post.json()).toMatchObject({ page: 5, status: 'queued' });

  const snap = await getProgress(request, doc.id);
  expect(snap.pages.find((p) => p.page === 5)).toMatchObject({ status: 'queued', queuePosition: 0 });

  await waitFor(() => convertSeq().length).toBe(8);
  // 第 1 页完成后立即解析第 5 页（显式请求插队），随后按队列顺序补全。
  expect(convertSeq().slice(0, 4)).toEqual(['page-1.pdf', 'page-5.pdf', 'page-2.pdf', 'page-3.pdf']);
});

test('显式请求置顶不被随后的阅读位置重排降级（pinned）', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1); // 第 1 页运行中，队列 [2..8]
  const post = await request.post(`${service.base}/api/documents/${doc.id}/pages/5/parse`);
  expect(post.status()).toBe(202); // 置顶：并发占满 → 排队且置于队首

  // 翻到第 8 页触发重排：置顶的第 5 页仍在队首，其余按 8 → 后续 → 前置排序。
  const put = await putReadingPosition(request, doc.id, 8);
  expect(put.status()).toBe(200);
  const queuedPages = (await put.json()).progress.pages
    .filter((p) => p.status === 'queued')
    .sort((a, b) => a.queuePosition - b.queuePosition)
    .map((p) => p.page);
  expect(queuedPages).toEqual([5, 8, 2, 3, 4, 6, 7]);

  await waitFor(() => convertSeq().length).toBe(8);
  // 第 1 页完成后：先解析置顶的第 5 页，再按新阅读顺序补全。
  expect(convertSeq()).toEqual([
    'page-1.pdf',
    'page-5.pdf',
    'page-8.pdf',
    'page-2.pdf',
    'page-3.pdf',
    'page-4.pdf',
    'page-6.pdf',
    'page-7.pdf',
  ]);
});

test('并发 2：两页同时转换（并行 in-flight），其余排队——同时验证开局双槽同步填充（无样本不 pacing）', async ({
  request,
}) => {
  await setup({ mockOptions: { convertDelayMs: 250 }, env: { READEVA_PARSE_CONCURRENCY: '2' } });
  const doc = await importFixtureA(request);

  const put = await putReadingPosition(request, doc.id, 1);
  const progress = (await put.json()).progress;
  // 并发 2：第 1、2 页同时进入 running（两个转换并行 in-flight），其余排队。
  expect(progress.pages[0]).toMatchObject({ page: 1, status: 'running' });
  expect(progress.pages[1]).toMatchObject({ page: 2, status: 'running' });
  expect(progress.running).toBe(2);
  expect(progress.pages.slice(2).every((p) => p.status === 'queued')).toBe(true);
  expect(progress.pages.slice(2).map((p) => p.page)).toEqual([3, 4, 5, 6, 7, 8]);

  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  // 并行不重复解析：每页恰好一次转换。
  expect(mock.convertCalls()).toBe(8);
});

test('并发 2 跳页插队：任一槽释放即开始，排在阅读顺序之前', async ({ request }) => {
  await setup({ mockOptions: { convertDelayMs: 250 }, env: { READEVA_PARSE_CONCURRENCY: '2' } });
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1); // p1、p2 占满两槽，[3..8] 排队
  // 跳到第 6 页：置顶队首，任一槽释放即开始（staggered，不预留空槽）。
  const put = await putReadingPosition(request, doc.id, 6);
  const queuedPages = (await put.json()).progress.pages
    .filter((p) => p.status === 'queued')
    .sort((a, b) => a.queuePosition - b.queuePosition)
    .map((p) => p.page);
  expect(queuedPages).toEqual([6, 7, 8, 3, 4, 5]);

  await waitFor(() => convertSeq().length).toBe(8);
  const seq = convertSeq();
  // 前两个转换是占槽的 p1/p2（并发 2 下两个提交的 mock 到达顺序可能交错，只断集合）。
  expect(seq.slice(0, 2).sort()).toEqual(['page-1.pdf', 'page-2.pdf']);
  // 插队语义：第 6 页先于被降级的 3/4/5（7/8 与 6 同批并行派发，到达顺序不新 assert）。
  const i6 = seq.indexOf('page-6.pdf');
  expect(i6).toBeGreaterThan(1);
  for (const later of ['page-3.pdf', 'page-4.pdf', 'page-5.pdf']) {
    expect(seq.indexOf(later), `page-6 应先于 ${later}`).toBeGreaterThan(i6);
  }
});

test('并发上限钳制：非法值回落 1，更高配置生效', async ({ playwright }) => {
  // 本用例在同一测试内多次杀树/重启服务。CI 上曾报 `Error: aborted`，根因不在用例
  // 请求本身：服务被树杀时其发往 mock 的转换上传仍在途，mock（与测试同进程）的请求
  // 体读取抛 `Error: aborted`，成为 worker 进程未处理 rejection，被 Playwright 归因
  // 到当前用例（main run 46693132195；已在 mock-docling.js 捕获修复）。此处保留
  // PR #38 的两道加固并补齐 Issue #41 第 11/12 项：每轮换新 request 上下文（不复用
  // 指向已杀服务的池化连接）、重启前等待端口释放并显式校验返回值（不静默继续）、
  // 断言失败路径同样释放上下文。均不改断言语义，健康路径上额外开销可忽略。
  // 注：playwright.request.newContext() 创建的独立上下文不继承 playwright.config.js
  // `use` 段（trace/viewport 等）——纯 API 请求无需这些能力，属已知差异，不在本次处理。
  let req = await playwright.request.newContext();
  const disposeReq = async () => {
    const ctx = req;
    req = undefined;
    if (ctx) await ctx.dispose();
  };
  try {
    for (const concurrency of ['0', 'abc']) {
      try {
        await setup({ env: { READEVA_PARSE_CONCURRENCY: concurrency } });
        const doc = await importFixtureA(req);
        const progress = (await (await putReadingPosition(req, doc.id, 1)).json()).progress;
        expect(progress.running).toBe(1);
        expect(progress.pages[0].status).toBe('running');
        expect(progress.pages[1].status).toBe('queued');
        await stopService(service);
        await expectPortReleased(service);
        await mock.close();
        service = undefined;
        mock = undefined;
      } finally {
        // 断言失败路径也释放本轮上下文；残留服务/mock 由 afterEach 兜底清理。
        await disposeReq();
      }
      req = await playwright.request.newContext(); // 健康路径：每轮换新上下文
    }

    // 更高配置生效：并发 3 → 三页同时 running。
    try {
      await setup({ env: { READEVA_PARSE_CONCURRENCY: '3' } });
      const doc = await importFixtureA(req);
      const progress = (await (await putReadingPosition(req, doc.id, 1)).json()).progress;
      expect(progress.running).toBe(3);
      expect(progress.pages.slice(0, 3).every((p) => p.status === 'running')).toBe(true);
      await stopService(service);
      await expectPortReleased(service);
      await mock.close();
      service = undefined;
      mock = undefined;
    } finally {
      await disposeReq();
    }
  } finally {
    // 外层兜底：任何未及内层 finally 的失败路径也保证释放。
    await disposeReq();
  }
});

test('扫全节流 READEVA_PARSE_SWEEP_DELAY_MS：固定间隔覆盖动态 pacing（开局填充后生效）', async ({
  request,
}) => {
  await setup({ env: { READEVA_PARSE_CONCURRENCY: '2', READEVA_PARSE_SWEEP_DELAY_MS: '400' } });
  const doc = await importFixtureA(request);

  // 开局填充：新会话立即填满两槽（不做 pacing，覆盖固定间隔同样豁免）。
  let progress = (await (await putReadingPosition(request, doc.id, 1)).json()).progress;
  expect(progress.pages[0]).toMatchObject({ page: 1, status: 'running' });
  expect(progress.pages[1]).toMatchObject({ page: 2, status: 'running' });

  // 开局填充之后，背景派发受固定 400ms 间隔约束：槽释放后下一页先排队等待。
  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBeGreaterThanOrEqual(2);
  progress = await getProgress(request, doc.id);
  expect(progress.running, '槽释放后未立即回填 → 固定节流生效').toBeLessThan(2);

  // 节流等待期间，显式请求/置顶页不受限：立即占用空闲槽。
  const post = await request.post(`${service.base}/api/documents/${doc.id}/pages/7/parse`);
  expect(post.status()).toBe(202);
  progress = await getProgress(request, doc.id);
  expect(progress.pages.find((p) => p.page === 7).status).toBe('running');

  // 节流计时器到点后恢复派发，直至扫全。
  await waitFor(async () => (await getProgress(request, doc.id)).running).toBeGreaterThan(0);
  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  expect(mock.convertCalls()).toBe(8);
});

test('动态 pacing：背景派发间隔随最近转换耗时缩放（慢页大间隔、快页小间隔）', async ({ request }) => {
  await setup({ mockOptions: { convertDelayMs: 700 }, env: { READEVA_PARSE_CONCURRENCY: '2' } });

  // 生成两份不同的 8 页 PDF（内容不同 → 不同文档身份）。
  const makePdf = async (size) => {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 8; i += 1) pdf.addPage(size);
    return Buffer.from(await pdf.save());
  };
  const importDoc = async (bytes, name) => {
    const res = await request.post(`${service.base}/api/documents/import`, {
      headers: { 'content-type': 'application/pdf', 'x-filename': name },
      data: bytes,
    });
    expect(res.status()).toBe(201);
    return (await res.json()).document;
  };

  // ---- 慢相（~780ms/页）：开局双槽同步填充（无样本不 pacing）；
  // 后续背景派发按慢页估计 pacing（间隔 ≈ 750×0.5 ≈ 375ms）。 ----
  const docA = await importDoc(await makePdf([595, 842]), 'slow-book.pdf');
  const markA = mock.requests.length;
  let progress = (await (await putReadingPosition(request, docA.id, 1)).json()).progress;
  expect(progress.pages[0].status).toBe('running');
  expect(progress.pages[1].status).toBe('running');
  await waitFor(async () => (await getProgress(request, docA.id)).succeeded).toBe(8);
  const slowSubmits = mock.requests.slice(markA).filter((r) => r.kind === 'convert');
  expect(slowSubmits).toHaveLength(8);
  const slowGap = Date.parse(slowSubmits[3].at) - Date.parse(slowSubmits[2].at);

  // ---- 快相（~85ms/页）：setConvertDelay 切换；新文档 = 新扫全会话 → 开局双槽
  // 同步填充（免 pacing），估计滚动收敛后后续派发间隔随之缩小 ----
  mock.setConvertDelay(30);
  const docB = await importDoc(await makePdf([612, 792]), 'fast-book.pdf');
  const markB = mock.requests.length;
  progress = (await (await putReadingPosition(request, docB.id, 1)).json()).progress;
  expect(progress.pages[0].status).toBe('running');
  expect(progress.pages[1].status).toBe('running');
  await waitFor(async () => (await getProgress(request, docB.id)).succeeded).toBe(8);
  const fastSubmits = mock.requests.slice(markB).filter((r) => r.kind === 'convert');
  expect(fastSubmits).toHaveLength(8);
  const fastGap = Date.parse(fastSubmits[5].at) - Date.parse(fastSubmits[4].at);

  // 阈值改用相对倍数 + 放宽下限：CI 负载下绝对毫秒数会飘，但「慢页间隔显著大于
  // 快页间隔」这一定性关系稳定。
  // 慢相间隔 ≈ 慢页转换耗时 × 0.5（≈375ms），快相间隔 ≈ 快页耗时 × 0.5（≈15-45ms）。
  expect(slowGap, `慢相 p3→p4 间隔 ${slowGap}ms 应 > 150（慢页估计 × 0.5 的放宽下限）`).toBeGreaterThan(150);
  expect(
    fastGap,
    `快相 p5→p6 间隔 ${fastGap}ms 应 < 慢相的一半（${slowGap}ms ÷ 2）：快页估计收敛`,
  ).toBeLessThan(slowGap / 2);
  expect(slowGap).toBeGreaterThan(fastGap);
});

test('B1 规模回归：进度/重排接口走轻量状态索引，不逐轮全量读盘（210 页 × ~600KB 记录）', async ({
  request,
}) => {
  await setup();
  // 生成 210 页 PDF 并导入。
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 210; i += 1) pdf.addPage([595, 842]);
  const importRes = await request.post(`${service.base}/api/documents/import`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'big-book.pdf' },
    data: Buffer.from(await pdf.save()),
  });
  expect(importRes.status()).toBe(201);
  const { document: doc } = await importRes.json();
  expect(doc.pageCount).toBe(210);

  // 直接落盘 210 条 ~600KB 的成功记录（含 base64 图片资源，等价真实单页记录体积）。
  const docDir = path.join(service.dataDir, 'parses', doc.id);
  fs.mkdirSync(docDir, { recursive: true });
  const filler = 'A'.repeat(600_000);
  for (let page = 1; page <= 210; page += 1) {
    const record = {
      schemaVersion: 1,
      documentId: doc.id,
      page,
      status: 'succeeded',
      parseId: crypto.createHash('sha256').update(`page-${page}`).digest('hex'),
      blocks: [
        { id: 'b0', order: 0, kind: 'paragraph', text: `page ${page} filler` },
        {
          id: 'b1',
          order: 1,
          kind: 'image',
          bbox: null,
          image: { uri: `data:image/png;base64,${filler}`, mimeType: 'image/png' },
        },
      ],
      meta: {
        engine: 'docling',
        requestedAt: null,
        completedAt: null,
        errors: [],
        pageContentSha256: filler.slice(0, 64),
      },
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(docDir, `page-${page}.json`), JSON.stringify(record));
  }

  // 预热：首次调用建立轻量状态索引（一次性成本，不设阈值）。
  const warm = await getProgress(request, doc.id);
  expect(warm.succeeded).toBe(210);
  expect(warm.pages.every((p) => p.status === 'succeeded')).toBe(true);

  // 稳态断言：连续调用命中轻量索引（每轮仅 stat），退回全量读盘会退化到数百 ms/轮。
  const timings = [];
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now();
    const snap = await getProgress(request, doc.id);
    timings.push(Date.now() - t0);
    expect(snap.succeeded).toBe(210);
    expect(snap.pages).toHaveLength(210);
  }
  for (const ms of timings) {
    expect(ms, `progress latency ${timings.join(',')}ms`).toBeLessThan(250);
  }

  // 阅读位置重排同样走轻量索引（全部页已有记录 → 队列为空，不触发解析）。
  const t0 = Date.now();
  const put = await putReadingPosition(request, doc.id, 105);
  const putMs = Date.now() - t0;
  expect(put.status()).toBe(200);
  expect((await put.json()).progress.queued).toBe(0);
  expect(putMs).toBeLessThan(250);
  expect(mock.convertCalls()).toBe(0);
});

test('单页解析请求不触发整本调度（Issue #3 行为保持）', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  const start = await request.post(`${service.base}/api/documents/${doc.id}/pages/3/parse`);
  expect(start.status()).toBe(202);
  expect(await start.json()).toMatchObject({ page: 3, status: 'running' });

  await waitFor(async () => (await getProgress(request, doc.id)).pages[2].status).toBe('succeeded');
  // 整本调度仅由阅读位置更新触发：其余页保持未开始，解析服务零新增请求。
  await new Promise((resolve) => setTimeout(resolve, 600));
  const snap = await getProgress(request, doc.id);
  expect(snap.succeeded).toBe(1);
  expect(snap.pages.filter((p) => p.status === 'idle').length).toBe(7);
  expect(mock.convertCalls()).toBe(1);
});

test('进度快照基于持久化记录：重启服务后进度不丢、已完成页不重新解析', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1);
  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  const before = await getProgress(request, doc.id);

  // 真实重启服务（同数据目录）：内存队列清空，进度从落盘记录恢复。
  const { dataDir, port } = service;
  await stopService(service);
  service = await startService({
    dataDir,
    port: Number(port),
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_DOCLING_POLL_INTERVAL_MS: '30',
      READEVA_PARSE_CONCURRENCY: '1',
    },
  });

  const after = await getProgress(request, doc.id);
  expect(after.succeeded).toBe(8);
  expect(after.pages).toEqual(before.pages);
  // 重启后上报阅读位置：全部页已有结果，队列保持空，解析服务零新增转换。
  const put = await putReadingPosition(request, doc.id, 6);
  expect((await put.json()).progress.succeeded).toBe(8);
  expect(mock.convertCalls()).toBe(8);
});

test('阅读位置与进度接口的参数校验与降级', async ({ request }) => {
  await setup();
  const doc = await importFixtureA(request);

  for (const page of [0, 9, 1.5, 'abc']) {
    const res = await putReadingPosition(request, doc.id, page);
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  }
  const missing = await request.put(`${service.base}/api/documents/${'0'.repeat(64)}/reading-position`, {
    data: { page: 1 },
  });
  expect(missing.status()).toBe(404);
  const missingProgress = await request.get(`${service.base}/api/documents/${'0'.repeat(64)}/parse/progress`);
  expect(missingProgress.status()).toBe(404);
});

/** 与 server/docling.js 相同方式抽取单页，建立 sha256 → 'A<page>'/'B<page>' 映射（跨文档轮转断言用）。 */
async function buildPageShaMap() {
  const map = {};
  const extract = async (file, pageNo) => {
    const source = await PDFDocument.load(fs.readFileSync(file), {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    const single = await PDFDocument.create();
    single.setCreationDate(new Date(0));
    single.setModificationDate(new Date(0));
    const [copied] = await single.copyPages(source, [pageNo - 1]);
    single.addPage(copied);
    return Buffer.from(await single.save());
  };
  for (let p = 1; p <= 8; p += 1) {
    const bytes = await extract(FIXTURE_A, p);
    map[crypto.createHash('sha256').update(bytes).digest('hex')] = `A${p}`;
  }
  for (let p = 1; p <= 4; p += 1) {
    const bytes = await extract(FIXTURE_B, p);
    map[crypto.createHash('sha256').update(bytes).digest('hex')] = `B${p}`;
  }
  return map;
}

test('未配置解析服务：阅读位置更新降级不调度，进度接口仍可用', async ({ request }) => {
  // 不设置 READEVA_DOCLING_URL。
  service = await startService();
  const doc = await importFixtureA(request);

  const put = await putReadingPosition(request, doc.id, 2);
  expect(put.status()).toBe(200);
  expect(await put.json()).toMatchObject({ documentId: doc.id, page: 2, scheduled: false });

  const snap = await getProgress(request, doc.id);
  expect(snap.total).toBe(8);
  expect(snap.idle).toBe(8);
  expect(snap.succeeded).toBe(0);
});

test('pacing 按文档分桶：A 的固定间隔不挡 B 的派发（跨文档轮转后 B 按自己的节奏推进）', async ({
  request,
}) => {
  // 固定 800ms 间隔 + 快页（~200ms）：背景派发必然受间隔约束；A 的间隔不得拖住 B。
  await setup({
    mockOptions: { convertDelayMs: 100 },
    env: { READEVA_PARSE_CONCURRENCY: '2', READEVA_PARSE_SWEEP_DELAY_MS: '800' },
  });
  const docA = await importFixtureA(request); // 8 页
  const resB = await request.post(`${service.base}/api/documents/import`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-b.pdf' },
    data: fs.readFileSync(FIXTURE_B),
  });
  expect(resB.status()).toBe(201);
  const docB = (await resB.json()).document; // 4 页

  await putReadingPosition(request, docA.id, 1);
  await putReadingPosition(request, docB.id, 1);
  await waitFor(async () => {
    const a = await getProgress(request, docA.id);
    const b = await getProgress(request, docB.id);
    return a.succeeded + b.succeeded;
  }).toBe(12);

  // 按单页字节 sha256 把 mock 提交记录映射回 (文档, 页码)。
  const shaMap = await buildPageShaMap();
  const seq = mock.requests.filter((r) => r.kind === 'convert').map((r) => shaMap[r.sha256] ?? r.filename);
  const at = (label) =>
    Date.parse(mock.requests.find((r) => r.kind === 'convert' && shaMap[r.sha256] === label).at);

  // B 的首页（开局填充）先于 A 的第一个被间隔约束的背景页派发：B 不被 A 的间隔挡住。
  expect(seq.indexOf('B1')).toBeLessThan(seq.indexOf('A3'));
  // B 的背景页间隔 ≈ B 自己的 800ms；若 A 的间隔叠加（旧全局实现）会被拖到 ~1600ms。
  const gapB = at('B3') - at('B2');
  expect(gapB, `B2→B3 间隔 ${gapB}ms 应 < 1200（按 B 自己的间隔，不被 A 叠加）`).toBeLessThan(1200);
  // 每页恰好一次转换。
  expect(mock.convertCalls()).toBe(12);
});

test('当前页豁免 pacing：跳页后当前页不被背景间隔拖住（固定间隔下立即派发）', async ({ request }) => {
  // 固定 1200ms 间隔 + 页耗时 ~300ms：背景页必然被间隔约束，当前页豁免立即派发。
  await setup({
    mockOptions: { convertDelayMs: 150 },
    env: { READEVA_PARSE_CONCURRENCY: '2', READEVA_PARSE_SWEEP_DELAY_MS: '1200' },
  });
  const doc = await importFixtureA(request);

  const put1 = await putReadingPosition(request, doc.id, 1);
  expect((await put1.json()).progress.running).toBe(2); // p1、p2 开局双槽
  const tJump = Date.now();
  // 立即跳页到 4：p4 成为当前页；p1/p2 仍在运行，p4 应随下一槽释放立即派发。
  await putReadingPosition(request, doc.id, 4);
  const at = (label) => {
    const rec = mock.requests.find((r) => r.kind === 'convert' && r.filename === label);
    return rec ? Date.parse(rec.at) : null;
  };
  await waitFor(() => at('page-4.pdf') !== null).toBe(true);
  const gap = at('page-4.pdf') - tJump;
  expect(gap, `跳页后 p4 派发间隔 ${gap}ms 应 < 900（豁免：~300ms；不豁免：1200ms+）`).toBeLessThan(900);

  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  expect(mock.convertCalls()).toBe(8);
});

test('不节流档：pacing 系数 0 关闭动态间隔，背景派发不被任何等待拖住', async ({ request }) => {
  await setup({
    mockOptions: { convertDelayMs: 700 },
    env: { READEVA_PARSE_CONCURRENCY: '2', READEVA_PARSE_SWEEP_PACING_FACTOR: '0' },
  });
  const doc = await importFixtureA(request);

  await putReadingPosition(request, doc.id, 1);
  await waitFor(async () => (await getProgress(request, doc.id)).succeeded).toBe(8);
  // 第 3、4 次提交（两个并发槽各自的第二个背景页）：系数 0 → 槽释放即派发，
  // 间隔 ≈ 并行页完成时间差（<150ms）；默认 0.5 系数下该间隔 ≈ 转换耗时×0.5（≥350ms）。
  const ats = mock.requests.filter((r) => r.kind === 'convert').map((r) => Date.parse(r.at));
  const gap = ats[3] - ats[2];
  expect(gap, `第 3→4 次提交间隔 ${gap}ms 应 < 150（系数 0：无 pacing 等待）`).toBeLessThan(150);
  expect(mock.convertCalls()).toBe(8);
});
