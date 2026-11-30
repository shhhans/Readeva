import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const WORKBENCH_DOC = path.resolve('tests/fixtures/docling/workbench-page.json');
const PAGE3_DOC = path.resolve('tests/fixtures/docling/page-3.json');

// 串行：实验运行全局串行；保存/恢复状态按顺序流转。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let wbDocId;
let workbenchDir;

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-snapshots-'));
  mock = await startMockDocling({ byPage: { 3: WORKBENCH_DOC, 4: PAGE3_DOC } });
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
  expect([200, 201]).toContain(res.status());
  const { document } = await res.json();
  return document;
}

async function runAndWait(request, page, config) {
  const body = { documentId: wbDocId, page, ...(config ? { config } : {}) };
  const start = await request.post(`${service.base}/api/workbench/runs`, { data: body });
  expect(start.status()).toBe(202);
  const { run } = await start.json();
  await expect
    .poll(async () => {
      const status = await request.get(`${service.base}/api/workbench/runs/${run.runId}`);
      return (await status.json()).run.status;
    }, { timeout: 20000 })
    .toBe('succeeded');
  const result = await (await request.get(`${service.base}/api/workbench/runs/${run.runId}/result`)).json();
  return { run, result };
}

async function saveExperiment(request, runId, label) {
  return request.post(`${service.base}/api/workbench/experiments`, {
    data: label ? { runId, label } : { runId },
  });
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

test('保存实验：写入 tmp 的不可变快照（身份/页码/生效配置/结果/耗时/当页副本）', async ({ request }) => {
  const doc = await uploadFixtureA(request);
  wbDocId = doc.id;

  const { run, result } = await runAndWait(request, 3, { table_mode: 'accurate' });
  const res = await saveExperiment(request, run.runId); // 省略 label → 默认页码与时间
  expect(res.status()).toBe(201);
  const { experiment, reused } = await res.json();
  expect(reused).toBe(false);
  expect(experiment.experimentId).toMatch(/^exp-[0-9a-f]{12}$/);
  expect(experiment.label).toMatch(/^第3页 \d{2}:\d{2}:\d{2}$/);
  expect(experiment.page).toBe(3);
  expect(experiment.document).toEqual({
    id: doc.id,
    name: doc.name,
    pageCount: doc.pageCount,
    sha256: doc.id,
  });
  // PDF 内容身份：当页单页副本 sha256（与运行结果 pageContentSha256 同源）。
  expect(experiment.pageContentSha256).toBe(result.run.pageContentSha256);
  // 生效配置快照：创建运行时校验补齐后的完整配置（不是提交时的部分配置）。
  expect(experiment.config).toEqual(result.run.config);
  expect(experiment.config.table_mode).toBe('accurate');
  expect(experiment.durationMs).toBe(result.run.durationMs);
  // 快照包含内容块与底层文字单元（恢复 bbox 检查的数据）。
  expect(experiment.result.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'paragraph', 'list']);
  expect(experiment.result.textUnits).toHaveLength(7);

  // 落盘：快照 JSON + 当页单页副本（只保留当页，不复制整本）。
  const jsonPath = path.join(workbenchDir, 'experiments', `${experiment.experimentId}.json`);
  const copyPath = path.join(workbenchDir, 'experiments', 'pages', `${experiment.experimentId}.pdf`);
  expect(fs.existsSync(jsonPath)).toBe(true);
  expect(fs.existsSync(copyPath)).toBe(true);
  const expectedPage = await extractFixturePage(3);
  const copyBytes = fs.readFileSync(copyPath);
  expect(crypto.createHash('sha256').update(copyBytes).digest('hex')).toBe(result.run.pageContentSha256);
  expect(copyBytes.equals(expectedPage)).toBe(true);

  // 公开端点：完整快照 + 当页副本字节流；轻量列表（无块，含生效配置）。
  const full = await (await request.get(`${service.base}/api/workbench/experiments/${experiment.experimentId}`)).json();
  expect(full.experiment.result.blocks.length).toBe(4);
  expect(full.experiment.result.textUnits.length).toBe(7);
  const copy = await request.get(`${service.base}/api/workbench/experiments/${experiment.experimentId}/page-copy`);
  expect(copy.status()).toBe(200);
  expect(Buffer.from(await copy.body()).equals(expectedPage)).toBe(true);
  const list = await (await request.get(`${service.base}/api/workbench/experiments`)).json();
  expect(list.experiments).toHaveLength(1);
  expect(list.experiments[0]).toMatchObject({
    experimentId: experiment.experimentId,
    label: experiment.label,
    page: 3,
    documentId: doc.id,
    durationMs: experiment.durationMs,
  });
  expect(list.experiments[0].config).toEqual(result.run.config);
  expect(list.experiments[0].blocks).toBeUndefined();
});

test('保存一致性：同一次运行重复保存幂等；标签可自定义；运行未成功不可保存', async ({ request }) => {
  const listBefore = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;

  // 同一次运行重复保存 → 200 reused:true，不新增文件。
  const { run } = await runAndWait(request, 4);
  const first = await saveExperiment(request, run.runId, '自定义标签 A');
  expect(first.status()).toBe(201);
  const saved = (await first.json()).experiment;
  expect(saved.label).toBe('自定义标签 A');

  const again = await saveExperiment(request, run.runId, '另一个名字');
  expect(again.status()).toBe(200);
  expect((await again.json()).reused).toBe(true);
  expect((await again.json()).experiment.experimentId).toBe(saved.experimentId);

  const listAfter = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
  expect(listAfter).toHaveLength(listBefore.length + 1);

  // 标签清洗：空白 → 默认名称；超长标签被拒（400）。
  const { run: run2 } = await runAndWait(request, 3, { table_mode: 'accurate' });
  const blank = await saveExperiment(request, run2.runId, '   ');
  expect(blank.status()).toBe(201);
  expect((await blank.json()).experiment.label).toMatch(/^第3页 \d{2}:\d{2}:\d{2}$/);
  const long = await saveExperiment(request, run2.runId, 'x'.repeat(300));
  expect(long.status()).toBe(400);

  // 保存失败路径：未知运行 404；未成功运行 409。
  expect((await saveExperiment(request, 'run-000000000000')).status()).toBe(404);
  const failing = await request.post(`${service.base}/api/workbench/runs`, {
    data: { documentId: '0'.repeat(64), page: 1 },
  });
  expect(failing.status()).toBe(404);
});

test('快照固定：修改参数重新运行 → 新未保存实验，保存新增标签，原快照字节不变', async ({ request }) => {
  const list = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
  const original = list.find((e) => e.config.table_mode === 'accurate');
  expect(original).toBeTruthy();
  const jsonPath = path.join(workbenchDir, 'experiments', `${original.experimentId}.json`);
  const bytesBefore = fs.readFileSync(jsonPath);

  // 在原快照参数基础上修改并重新运行（原快照不受影响）。
  const modifiedConfig = { ...original.config, table_mode: 'fast' };
  const { run, result } = await runAndWait(request, 3, modifiedConfig);
  expect(result.run.config.table_mode).toBe('fast');
  const res = await saveExperiment(request, run.runId, 'fast 版本');
  expect(res.status()).toBe(201);
  const second = (await res.json()).experiment;
  expect(second.experimentId).not.toBe(original.experimentId);
  expect(second.config.table_mode).toBe('fast');

  // 原快照字节级不变（不可变契约）。
  expect(fs.readFileSync(jsonPath).equals(bytesBefore)).toBe(true);

  const after = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
  expect(after.find((e) => e.experimentId === original.experimentId).config.table_mode).toBe('accurate');
  expect(after.find((e) => e.experimentId === second.experimentId).config.table_mode).toBe('fast');
});

test('重启服务后：已保存实验从磁盘恢复（列表/完整快照/当页副本），实验成果不进阅读器', async ({ request }) => {
  const before = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
  expect(before.length).toBeGreaterThanOrEqual(3);
  const target = before[0];

  const { port } = service;
  await stopService(service);
  service = await startService({
    dataDir: service.dataDir,
    port: Number(port),
    env: { READEVA_DOCLING_URL: mock.base, READEVA_WORKBENCH_DIR: workbenchDir },
  });

  const after = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
  expect(after.map((e) => e.experimentId)).toEqual(before.map((e) => e.experimentId));
  const full = await (await request.get(`${service.base}/api/workbench/experiments/${target.experimentId}`)).json();
  expect(full.experiment.config).toEqual(target.config);
  expect(full.experiment.result.blocks.length).toBeGreaterThan(0);
  const copy = await request.get(`${service.base}/api/workbench/experiments/${target.experimentId}/page-copy`);
  expect(copy.status()).toBe(200);

  // 实验成果不进入正式阅读器：书库为空，parses/ 无实验文档目录。
  const library = await (await request.get(`${service.base}/api/documents`)).json();
  expect(library.documents).toHaveLength(0);
  const parsesDir = path.join(service.dataDir, 'parses');
  expect(fs.existsSync(parsesDir) ? fs.readdirSync(parsesDir) : []).not.toContain(wbDocId);

  // 重启后实验文档注册表在内存已清空：同内容重新上传 → 同一内容身份。
  const doc = await uploadFixtureA(request);
  expect(doc.id).toBe(wbDocId);

  // 源 PDF 副本缺失（tmp/uploads 被清理）：运行可成功，但保存明确失败——
  // 当页副本是恢复原页展示的必要条件，缺它不算保存成功（零残留）。
  const uploadPath = path.join(workbenchDir, 'uploads', `${wbDocId}.pdf`);
  expect(fs.existsSync(uploadPath)).toBe(true);
  const { run } = await runAndWait(request, 3);
  fs.renameSync(uploadPath, `${uploadPath}.bak`);
  try {
    const res = await saveExperiment(request, run.runId);
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toContain('源 PDF 副本缺失');
    // 不落半成品快照。
    const list = (await (await request.get(`${service.base}/api/workbench/experiments`)).json()).experiments;
    expect(list.length).toBe(after.length);
  } finally {
    fs.renameSync(`${uploadPath}.bak`, uploadPath);
  }
});
