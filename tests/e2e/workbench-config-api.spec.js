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

// 串行：实验运行全局串行（一次只运行一个实验），状态按顺序流转。
test.describe.configure({ mode: 'serial' });

let mock;
let service;
let wbDocId;
let workbenchDir;

/** Mock 目录默认值（workbench-catalog.json + 实验台基线覆盖后的 exposed defaults）。 */
const EFFECTIVE_DEFAULTS = {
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
};

test.beforeAll(async () => {
  workbenchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-config-api-'));
  mock = await startMockDocling({ byPage: { 3: WORKBENCH_DOC } });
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

async function startRun(request, page, config) {
  const body = { documentId: wbDocId, page, ...(config ? { config } : {}) };
  const res = await request.post(`${service.base}/api/workbench/runs`, { data: body });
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

async function runAndWait(request, page, config) {
  const start = await startRun(request, page, config);
  expect(start.status()).toBe(202);
  const { run } = await start.json();
  await waitForRunStatus(request, run.runId, 'succeeded');
  const result = await (await request.get(`${service.base}/api/workbench/runs/${run.runId}/result`)).json();
  return { run, result };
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

test('配置目录：按运行服务实际版本返回全部字段（分组/默认值/分支）与资源状态', async ({ request }) => {
  const doc = await uploadFixtureA(request);
  wbDocId = doc.id;

  const config = await (await request.get(`${service.base}/api/workbench/config`)).json();
  expect(config.service).toMatchObject({ configured: true, reachable: true, version: '2.153.0' });

  // 字段全集来自运行服务目录：mock 目录的每个字段都暴露，未隐藏任何管线配置。
  const keys = config.catalog.fields.map((f) => f.key);
  expect(keys).toEqual([
    'to_formats',
    'image_export_mode',
    'ocr',
    'force_ocr',
    'ocr_lang',
    'ocr_engine',
    'table_mode',
    'pipeline',
    'vlm_model',
    'do_formula_enrichment',
    'page_range',
  ]);
  // 实验台基线覆盖：内容块展示依赖 json 输出（to_formats 默认并入 json）。
  const toFormats = config.catalog.fields.find((f) => f.key === 'to_formats');
  expect(toFormats.default).toEqual(['json']);
  expect(toFormats.description).toContain('json');
  const imageMode = config.catalog.fields.find((f) => f.key === 'image_export_mode');
  expect(imageMode.default).toBe('embedded');

  // 分组视图：每组字段非空，未知分组不出现；分组覆盖全部字段。
  expect(config.catalog.groups.length).toBeGreaterThanOrEqual(3);
  const groupedKeys = config.catalog.groups.flatMap((g) => g.fields.map((f) => f.key));
  expect(new Set(groupedKeys)).toEqual(new Set(keys));
  for (const group of config.catalog.groups) {
    expect(group.fields.length).toBeGreaterThan(0);
    expect(typeof group.label).toBe('string');
  }

  // 引擎分支带依赖引用（choices[].deps）与条件显隐（vlm_model requires pipeline=vlm）。
  const ocrEngine = config.catalog.fields.find((f) => f.key === 'ocr_engine');
  expect(ocrEngine.choices.map((c) => c.value)).toEqual(['auto', 'easyocr', 'tesserocr', 'rapidocr']);
  expect(ocrEngine.choices.find((c) => c.value === 'easyocr').deps).toEqual(['pkg:easyocr']);
  const vlmModel = config.catalog.fields.find((f) => f.key === 'vlm_model');
  expect(vlmModel.requires).toEqual({ key: 'pipeline', values: ['vlm'] });

  // 资源状态透传（可用/缺少 + 提示），供「缺少资源时提示需求」展示。
  const resources = config.resources;
  expect(resources.length).toBeGreaterThanOrEqual(5);
  expect(resources.find((r) => r.id === 'pkg:easyocr')).toMatchObject({ available: false });
  expect(resources.find((r) => r.id === 'pkg:easyocr').note).toContain('自行安装');
  expect(resources.find((r) => r.id === 'bin:tesseract')).toMatchObject({ available: true });
});

test('运行固定校验并补齐默认值后的实际生效配置（结果明确回显）', async ({ request }) => {
  // 提交部分配置：其余字段补齐默认值；to_formats 指定值不含 json 时并入 json。
  const { result } = await runAndWait(request, 3, {
    table_mode: 'accurate',
    ocr_engine: 'tesserocr',
    to_formats: ['html'],
  });
  expect(result.run.config).toEqual({
    ...EFFECTIVE_DEFAULTS,
    table_mode: 'accurate',
    ocr_engine: 'tesserocr',
    to_formats: ['html', 'json'],
  });

  // 实际生效配置确实传递给解析服务（multipart 表单字段与快照一致）。
  await expect
    .poll(() => mock.requests.filter((r) => r.kind === 'convert' && r.filename === 'page-3.pdf').length, { timeout: 5000 })
    .toBe(1);
  const fields = mock.requests.find((r) => r.kind === 'convert' && r.filename === 'page-3.pdf').fields;
  expect(fields['table_mode']).toBe('accurate');
  expect(fields['ocr_engine']).toBe('tesserocr');
  expect(fields['to_formats']).toEqual(['html', 'json']);
  expect(fields['ocr']).toBe('true');
  expect(fields['vlm_model']).toBe('granite-docling');
  // 空数组字段不进入表单（submitPage 对空数组零字段；服务端用目录默认）。
  expect(fields['page_range']).toBeUndefined();
});

test('未提交配置：运行固定为补齐全部默认值后的生效配置', async ({ request }) => {
  const { result } = await runAndWait(request, 3);
  expect(result.run.config).toEqual(EFFECTIVE_DEFAULTS);
  const convert = mock.requests.filter((r) => r.kind === 'convert' && r.filename === 'page-3.pdf').pop();
  expect(convert.fields['table_mode']).toBe('fast');
  expect(convert.fields['image_export_mode']).toBe('embedded');
});

test('非法配置明确拒绝（未知字段/类型/枚举选项），失败不产生解析提交', async ({ request }) => {
  const cases = [
    { config: { ocr_engin: 'easyocr' }, detail: 'unknown-field', errorContains: '配置校验失败' },
    { config: { ocr: 'yes' }, detail: 'invalid-type', errorContains: '配置校验失败' },
    { config: { ocr_engine: 'not-an-engine' }, detail: 'invalid-choice', errorContains: '配置校验失败' },
    { config: { to_formats: ['json', 42] }, detail: 'invalid-type', errorContains: '配置校验失败' },
    { config: { page_range: [1, 'x'] }, detail: 'invalid-type', errorContains: '配置校验失败' },
    { config: { table_mode: null }, detail: 'null-value', errorContains: '配置校验失败' },
    { config: [1, 2], detail: 'not-object', errorContains: 'config must be a JSON object' },
  ];
  const before = mock.convertCalls();
  for (const { config, detail, errorContains } of cases) {
    const res = await startRun(request, 3, config);
    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('invalid-config');
    expect(body.error).toContain(errorContains);
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.some((d) => d.error === detail)).toBe(true);
  }
  expect(mock.convertCalls()).toBe(before);
});

test('配置目录不可用：运行退回基线快照（不低于 #30 能力），配置端点明确提示', async ({ request }) => {
  const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-wb-fallback-'));
  const noCatalog = await startMockDocling({ catalogPath: null });
  const fallbackService = await startService({
    env: { READEVA_DOCLING_URL: noCatalog.base, READEVA_WORKBENCH_DIR: fallbackDir },
  });
  try {
    const config = await (await request.get(`${fallbackService.base}/api/workbench/config`)).json();
    expect(config.service).toMatchObject({ configured: true, reachable: false });
    expect(config.catalog).toBeNull();
    expect(config.resources).toBeNull();

    const upload = await request.post(`${fallbackService.base}/api/workbench/documents`, {
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      data: fs.readFileSync(FIXTURE_A),
    });
    const { document } = await upload.json();
    const start = await request.post(`${fallbackService.base}/api/workbench/runs`, {
      data: { documentId: document.id, page: 1 },
    });
    expect(start.status()).toBe(202);
    const { run } = await start.json();
    await expect
      .poll(async () => {
        const status = await request.get(`${fallbackService.base}/api/workbench/runs/${run.runId}`);
        return (await status.json()).run.status;
      }, { timeout: 20000 })
      .toBe('succeeded');
    const result = await (
      await request.get(`${fallbackService.base}/api/workbench/runs/${run.runId}/result`)
    ).json();
    expect(result.run.config).toEqual({ to_formats: ['json'], image_export_mode: 'embedded' });
  } finally {
    await stopService(fallbackService);
    await noCatalog.close();
    fs.rmSync(fallbackDir, { recursive: true, force: true });
  }
});
