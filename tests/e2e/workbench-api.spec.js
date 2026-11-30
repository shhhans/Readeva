import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
// 第 2 页：仅图片（底层文字单元不可用）；第 3 页：内容块 + 底层文字单元 + 缺位置单元。
const PICTURE_ONLY_DOC = path.resolve('tests/fixtures/docling/picture-only-page.json');
const WORKBENCH_DOC = path.resolve('tests/fixtures/docling/workbench-page.json');

// 串行：实验运行全局串行（一次只运行一个实验），状态按顺序流转。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let wbDocId;
let workbenchDir;

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-workbench-api-'));
  mock = await startMockDocling({ byPage: { 2: PICTURE_ONLY_DOC, 3: WORKBENCH_DOC } });
  service = await startService({
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });
});

test.afterAll(async () => {
  await stopService(service);
  await mock.close();
  fs.rmSync(workbenchDir, { recursive: true, force: true });
});

async function uploadFixtureA(request) {
  const res = await request.post(`${service.base}/api/workbench/documents`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    data: fs.readFileSync(FIXTURE_A),
  });
  // 201 新建 / 200 同内容已存在（内容寻址幂等）。
  expect([200, 201]).toContain(res.status());
  const { document } = await res.json();
  return document;
}

async function startRun(request, page) {
  const res = await request.post(`${service.base}/api/workbench/runs`, {
    data: { documentId: wbDocId, page },
  });
  expect([202, 409]).toContain(res.status());
  return res;
}

async function waitForRunStatus(request, runId, expected, timeout = 20000) {
  await expect
    .poll(
      async () => {
        const res = await request.get(`${service.base}/api/workbench/runs/${runId}`);
        return (await res.json()).run.status;
      },
      { timeout, intervals: [200, 400, 800] },
    )
    .toBe(expected);
}

/** 与服务端 extractPage 相同方式抽取单页（固定元数据 → 字节确定）。 */
async function extractFixturePage(pageNo) {
  const source = await PDFDocument.load(fs.readFileSync(FIXTURE_A), {
    ignoreEncryption: true,
    updateMetadata: false,
  });
  const single = await PDFDocument.create();
  single.setCreationDate(new Date(0));
  single.setModificationDate(new Date(0));
  const [copied] = await single.copyPages(source, [pageNo - 1]);
  single.addPage(copied);
  return Buffer.from(await single.save());
}

function mockConvertsFor(filename) {
  return mock.requests.filter((r) => r.kind === 'convert' && r.filename === filename);
}

test('上传本地 PDF：实验 tmp 副本独立于书库与解析存储', async ({ request }) => {
  const doc = await uploadFixtureA(request);
  wbDocId = doc.id;
  expect(doc.id).toMatch(/^[0-9a-f]{64}$/);
  expect(doc.pageCount).toBe(8);
  expect(doc.name).toBe('sample-a.pdf');
  expect(doc.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(FIXTURE_A)).digest('hex'));

  // 不入书库：书库列表为空，reader 文档端点对实验文档 404。
  const library = await (await request.get(`${service.base}/api/documents`)).json();
  expect(library.documents).toHaveLength(0);
  const readerDoc = await request.get(`${service.base}/api/documents/${wbDocId}`);
  expect(readerDoc.status()).toBe(404);

  // 实验副本落在独立 tmp 目录，内容与上传字节一致；书库侧零写入。
  const uploadPath = path.join(workbenchDir, 'uploads', `${wbDocId}.pdf`);
  expect(fs.existsSync(uploadPath)).toBe(true);
  expect(crypto.createHash('sha256').update(fs.readFileSync(uploadPath)).digest('hex')).toBe(doc.sha256);
  // 书库 PDF 副本目录存在但为空（实验上传不入书库）。
  expect(fs.readdirSync(path.join(service.dataDir, 'library'))).toEqual([]);
  const parsesDir = path.join(service.dataDir, 'parses');
  expect(fs.existsSync(parsesDir) ? fs.readdirSync(parsesDir) : []).not.toContain(wbDocId);

  // 文件端点回传上传字节（PDF.js 渲染数据源）。
  const file = await request.get(`${service.base}/api/workbench/documents/${wbDocId}/file`);
  expect(file.status()).toBe(200);
  const bytes = await file.body();
  expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(doc.sha256);
});

test('运行绑定提交时的页面：单页字节流提交，结果与配置快照按页归属', async ({ request }) => {
  const start = await startRun(request, 3);
  expect(start.status()).toBe(202);
  const { run } = await start.json();
  expect(run.page).toBe(3);
  expect(run.status).toBe('running');
  expect(run.runId).toMatch(/^run-[0-9a-f]{12}$/);

  await waitForRunStatus(request, run.runId, 'succeeded');
  const status = await (await request.get(`${service.base}/api/workbench/runs/${run.runId}`)).json();
  expect(status.run.page).toBe(3);
  expect(typeof status.run.durationMs).toBe('number');
  expect(status.run.durationMs).toBeGreaterThanOrEqual(0);

  const result = await (await request.get(`${service.base}/api/workbench/runs/${run.runId}/result`)).json();
  expect(result.run.page).toBe(3);
  expect(result.run.documentId).toBe(wbDocId);
  expect(result.run.status).toBe('succeeded');
  // 生效配置回显（#31）：补齐默认值后的完整配置（含实验台基线 to_formats=json）。
  expect(result.run.config).toEqual({
    to_formats: ['json'],
    image_export_mode: 'embedded',
    ocr: true,
    force_ocr: false,
    ocr_lang: [],
    ocr_engine: 'auto',
    table_mode: 'fast',
    pipeline: 'standard',
    vlm_model: 'granite-docling',
    do_formula_enrichment: false,
    page_range: [],
  });
  expect(result.run.parseId).toMatch(/^[0-9a-f]{64}$/);
  expect(result.run.pageContentSha256).toMatch(/^[0-9a-f]{64}$/);

  // 提交的是第 3 页的单页字节流（filename 固定 page-N.pdf，契约不依赖共享路径）。
  // waitForRunStatus 已确认成功：转换必定已发生。
  const converts = mockConvertsFor('page-3.pdf');
  expect(converts).toHaveLength(1);
  const expected = await extractFixturePage(3);
  expect(converts[0].sha256).toBe(crypto.createHash('sha256').update(expected).digest('hex'));

  // 结果不写入阅读器解析存储（内存 run 记录，parses 下无该实验文档目录）。
  const parsesDir = path.join(service.dataDir, 'parses');
  expect(fs.existsSync(parsesDir) ? fs.readdirSync(parsesDir) : []).not.toContain(wbDocId);
});

test('运行结果包含最终内容块与底层文字单元（缺位置不阻止文字检查）', async ({ request }) => {
  const { run } = await (await startRun(request, 3)).json();
  await waitForRunStatus(request, run.runId, 'succeeded');
  const { run: result } = await (
    await request.get(`${service.base}/api/workbench/runs/${run.runId}/result`)
  ).json();

  // 最终内容块：标题 + 两段 + 列表（3 个列表项合并为 1 块）。
  expect(result.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'paragraph', 'list']);
  expect(result.blocks.every((b) => b.bbox)).toBe(true);

  // 底层文字单元：texts[] 逐条保留（列表项未合并、页眉页脚保留并标记 furniture）。
  expect(result.textUnits).toHaveLength(7);
  const labels = result.textUnits.map((u) => u.label);
  expect(labels).toEqual([
    'title',
    'paragraph',
    'paragraph',
    'list_item',
    'list_item',
    'list_item',
    'page_footer',
  ]);
  const noPositionUnit = result.textUnits[5];
  expect(noPositionUnit.bbox).toBeNull();
  expect(noPositionUnit.text).toContain('no provenance');
  expect(result.textUnits[6].layer).toBe('furniture');
  expect(result.textUnits.every((u) => typeof u.text === 'string' && u.text.length > 0)).toBe(true);
});

test('一次只运行一个实验：运行中再次请求 409，结束后可再次运行', async ({ request }) => {
  mock.setConvertDelay(600);
  const first = await startRun(request, 1);
  expect(first.status()).toBe(202);
  const { run: active } = await first.json();

  // 运行中：第二次运行被拒绝（一次只运行一个实验，不做排队）。
  const second = await startRun(request, 2);
  expect(second.status()).toBe(409);
  const secondBody = await second.json();
  expect(secondBody.error).toContain('another run is in progress');
  expect(secondBody.runId).toBe(active.runId);
  expect(mockConvertsFor('page-2.pdf')).toHaveLength(0);

  await waitForRunStatus(request, active.runId, 'succeeded');
  mock.setConvertDelay(0);

  // 结束后：可再次运行（串行提交顺序 page-1 → page-2）。
  const third = await startRun(request, 2);
  expect(third.status()).toBe(202);
  const { run: nextRun } = await third.json();
  await waitForRunStatus(request, nextRun.runId, 'succeeded');
  await expect.poll(() => mockConvertsFor('page-2.pdf').length, { timeout: 5000 }).toBe(1);
});

test('失败原因可见且带耗时，失败后可再次运行', async ({ request }) => {
  mock.setFailPages({ 5: 'mock workbench conversion failed' });
  const { run } = await (await startRun(request, 5)).json();
  await waitForRunStatus(request, run.runId, 'failed');

  const status = await (await request.get(`${service.base}/api/workbench/runs/${run.runId}`)).json();
  expect(status.run.page).toBe(5);
  expect(status.run.status).toBe('failed');
  expect(status.run.error).toContain('mock workbench conversion failed');
  expect(typeof status.run.durationMs).toBe('number');

  // 失败运行没有结果可取回。
  const failedResult = await request.get(`${service.base}/api/workbench/runs/${run.runId}/result`);
  expect(failedResult.status()).toBe(404);

  // 失败后可再次运行（解除注入后成功）。
  mock.setFailPages(null);
  const retry = await startRun(request, 5);
  expect(retry.status()).toBe(202);
  const { run: retryRun } = await retry.json();
  await waitForRunStatus(request, retryRun.runId, 'succeeded');
  expect((await request.get(`${service.base}/api/workbench/runs/${retryRun.runId}/result`)).status()).toBe(200);
  expect(mockConvertsFor('page-5.pdf')).toHaveLength(2);
});

test('运行结果归属固定：同一实验文档多页运行互不串页', async ({ request }) => {
  const beforeConverts = mock.convertCalls();
  const page2Run = await startRun(request, 2);
  expect(page2Run.status()).toBe(202);
  const { run: page2 } = await page2Run.json();
  await waitForRunStatus(request, page2.runId, 'succeeded');

  const page2Result = await (
    await request.get(`${service.base}/api/workbench/runs/${page2.runId}/result`)
  ).json();
  expect(page2Result.run.page).toBe(2);
  // 第 2 页固定返回图片专用文档：blocks 与 units 按当页解析身份归属，不与其他页混。
  expect(page2Result.run.blocks.map((b) => b.kind)).toEqual(['image']);
  expect(page2Result.run.textUnits).toEqual([]);
  // 底层文字单元不可用（实际输出未提供）由空数组表达，不阻塞内容块检查。
  expect(page2Result.run.blocks[0].bbox).not.toBeNull();

  // 本轮恰好新增一次转换（page-2），不触碰其他页的结果。
  expect(mock.convertCalls() - beforeConverts).toBe(1);
  expect(mockConvertsFor('page-2.pdf')).toHaveLength(2); // 早前 409 用例 1 次 + 本轮 1 次
});

test('参数校验：未知文档 / 页码越界 / 未知运行', async ({ request }) => {
  const missingDoc = await request.post(`${service.base}/api/workbench/runs`, {
    data: { documentId: '0'.repeat(64), page: 1 },
  });
  expect(missingDoc.status()).toBe(404);

  for (const page of [0, 999, 'abc']) {
    const res = await request.post(`${service.base}/api/workbench/runs`, {
      data: { documentId: wbDocId, page },
    });
    expect(res.status()).toBe(400);
  }

  const missingRun = await request.get(`${service.base}/api/workbench/runs/run-000000000000`);
  expect(missingRun.status()).toBe(404);
  const missingRunResult = await request.get(`${service.base}/api/workbench/runs/run-000000000000/result`);
  expect(missingRunResult.status()).toBe(404);
  const missingDocFile = await request.get(`${service.base}/api/workbench/documents/${'0'.repeat(64)}/file`);
  expect(missingDocFile.status()).toBe(404);
});

test('非 PDF 上传被拒绝（与书库导入同口径）', async ({ request }) => {
  const notPdf = await request.post(`${service.base}/api/workbench/documents`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'fake.pdf' },
    data: Buffer.from('this is not a pdf'),
  });
  expect(notPdf.status()).toBe(400);
  const empty = await request.post(`${service.base}/api/workbench/documents`, {
    headers: { 'content-type': 'application/pdf', 'x-filename': 'empty.pdf' },
    data: Buffer.alloc(0),
  });
  expect(empty.status()).toBe(400);
});

test('未配置 Docling：上传与浏览可用，运行 503', async ({ request }) => {
  const standaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-workbench-nodocling-'));
  const standalone = await startService({ env: { READEVA_WORKBENCH_DIR: standaloneDir } });
  try {
    const health = await request.get(`${standalone.base}/api/health`);
    expect(health.status()).toBe(200);

    const upload = await request.post(`${standalone.base}/api/workbench/documents`, {
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      data: fs.readFileSync(FIXTURE_A),
    });
    expect(upload.status()).toBe(201);
    const { document } = await upload.json();

    const run = await request.post(`${standalone.base}/api/workbench/runs`, {
      data: { documentId: document.id, page: 1 },
    });
    expect(run.status()).toBe(503);
    expect((await run.json()).error).toContain('docling service not configured');
  } finally {
    await stopService(standalone);
    fs.rmSync(standaloneDir, { recursive: true, force: true });
  }
});

test('重启服务后：实验会话结束（内存注册表），书库与解析存储仍零实验残留', async ({ request }) => {
  const { port } = service;
  await stopService(service);
  service = await startService({
    dataDir: service.dataDir,
    port: Number(port),
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });

  // 实验文档注册表在内存：重启后实验会话结束（快照保存属后续 Issue）。
  const gone = await request.get(`${service.base}/api/workbench/documents/${wbDocId}`);
  expect(gone.status()).toBe(404);

  // 同内容重新上传 → 同一内容身份（幂等），可继续实验。
  const doc = await uploadFixtureA(request);
  expect(doc.id).toBe(wbDocId);
  const start = await startRun(request, 1);
  expect(start.status()).toBe(202);
  const { run } = await start.json();
  await waitForRunStatus(request, run.runId, 'succeeded');

  // 阅读器侧零实验残留：书库为空、parses 无实验文档目录。
  const library = await (await request.get(`${service.base}/api/documents`)).json();
  expect(library.documents).toHaveLength(0);
  const parsesDir = path.join(service.dataDir, 'parses');
  expect(fs.existsSync(parsesDir) ? fs.readdirSync(parsesDir) : []).not.toContain(wbDocId);
});
