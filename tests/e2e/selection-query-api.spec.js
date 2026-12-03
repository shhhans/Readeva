import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const TEST_KEY = 'test-query-key';

/**
 * Issue #55 服务级黑盒：选择查询的两个临时查询端点（不持久化）。
 *
 * - `POST …/word-lookup`：词典命中直接返回词条；词典未收录自动回退带所在句子
 *   上下文的 LLM 解释（标注来源）；词典故障明确报告 dictionaryError 并同时走 LLM；
 *   LLM 失败 502；未配置 503；parseId 不一致 409。
 * - `POST …/selection-preview`：选文翻译预览（默认中文），只翻译不落盘
 *   （GET translations 前后一致），失败不写入；参数校验与 POST /translations 同语义。
 *
 * 全部使用固定词典 fixture、固定 mock MiniMax（可注入失败/检查请求记录）与
 * mock Docling，不依赖真实外部服务与密钥。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let parseId;

test.beforeAll(async () => {
  const dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-query-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  minimax = await startMockMinimax({
    // LLM 解释请求（word-lookup 回退）的 user message 以 "Word:" 开头：返回确定性解释。
    translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
  });
  docling = await startMockDocling({});
  service = await startService({
    env: {
      READEVA_DOCLING_URL: docling.base,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: TEST_KEY,
      READEVA_ECDICT_DIR: dictDir,
    },
  });
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  docId = (await res.json()).document.id;
  await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`, { method: 'POST' });
  await expect
    .poll(async () => {
      const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
      return (await r.json()).status;
    })
    .toBe('succeeded');
  parseId = (await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()).parse
    .parseId;
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
});

const lookup = (body) =>
  fetch(`${service.base}/api/documents/${docId}/pages/1/word-lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const preview = (body) =>
  fetch(`${service.base}/api/documents/${docId}/pages/1/selection-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test.describe('整词查词端点（词典命中 → LLM 句子上下文回退）', () => {
  test('词典命中：返回词条与归因，不调用 LLM', async () => {
    const callsBefore = minimax.chatCalls();
    const res = await lookup({ word: 'cabin', context: 'the cabin identity', parseId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('dictionary');
    expect(body.word).toBe('cabin');
    expect(body.entry.phonetic).toBe("'kæbɪn");
    expect(body.entry.translation).toContain('客舱');
    expect(body.license.name).toBe('MIT');
    expect(body.dataSources).toContain('ECDICT');
    expect(minimax.chatCalls()).toBe(callsBefore);
  });

  test('词典未收录：自动回退带所在句子上下文的 LLM 解释并标注来源', async () => {
    const callsBefore = minimax.chatCalls();
    const context = 'This paragraph deliberately carries no provenance, so it must still be displayed.';
    const res = await lookup({ word: 'provenance', context, parseId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('llm');
    expect(body.word).toBe('provenance');
    expect(body.explanation).toContain('【释】');
    expect(body.model).toBe('MiniMax-M3.1-Flash');
    expect(body.dictionaryError).toBeNull();
    expect(minimax.chatCalls()).toBe(callsBefore + 1);
    // LLM 输入包含所选词与所在句子上下文（mock 记录的 user message 可验证）。
    const request = minimax.requests.at(-1);
    expect(request.text).toContain('provenance');
    expect(request.text).toContain('This paragraph deliberately carries no provenance');
  });

  test('词典未收录且无上下文：仍回退 LLM（解释不依赖句子）', async () => {
    const callsBefore = minimax.chatCalls();
    const res = await lookup({ word: 'well-known', parseId });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('llm');
    expect(body.explanation).toContain('【释】');
    expect(minimax.chatCalls()).toBe(callsBefore + 1);
    const request = minimax.requests.at(-1);
    expect(request.text).toContain('well-known');
  });

  test('词典故障：明确报告 dictionaryError，同时走 LLM 回退', async () => {
    // 独立服务：词典目录显式为空（数据未准备 = 词典故障形态之一）。
    const emptyDict = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-empty-query-'));
    const localMinimax = await startMockMinimax({ translate: () => '【释】fallback' });
    const localDocling = await startMockDocling({});
    const localService = await startService({
      env: {
        READEVA_DOCLING_URL: localDocling.base,
        READEVA_MINIMAX_BASE_URL: `${localMinimax.base}/v1`,
        MINIMAX_API_KEY: TEST_KEY,
        READEVA_ECDICT_DIR: emptyDict,
      },
    });
    try {
      const res = await fetch(`${localService.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const localDocId = (await res.json()).document.id;
      await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`, { method: 'POST' });
      await expect
        .poll(async () => {
          const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`);
          return (await r.json()).status;
        })
        .toBe('succeeded');
      const localParseId = (
        await (await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse/result`)).json()
      ).parse.parseId;
      const res2 = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/word-lookup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: 'cabin', context: 'the cabin identity', parseId: localParseId }),
      });
      expect(res2.status).toBe(200);
      const body = await res2.json();
      expect(body.source).toBe('llm');
      expect(body.explanation).toContain('【释】');
      expect(body.dictionaryError).toBe('dictionary data not prepared');
      expect(localMinimax.chatCalls()).toBe(1);
    } finally {
      await stopService(localService);
      await localDocling.close();
      await localMinimax.close();
    }
  });

  test('词典未收录且 LLM 失败：502 明确反馈（失败不缓存为成功）', async () => {
    minimax.setBehavior([{ mode: 'failure', httpStatus: 500, message: 'mock upstream down' }]);
    try {
      const res = await lookup({ word: 'provenance', context: 'no provenance here', parseId });
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body.error).toContain('word explanation failed');
      expect(body.error).toContain('mock upstream down');
    } finally {
      minimax.setBehavior(null);
    }
  });

  test('词典未收录且 LLM 未配置：503 明确反馈', async () => {
    const localMinimax = await startMockMinimax();
    const localDocling = await startMockDocling({});
    const localService = await startService({
      env: {
        READEVA_DOCLING_URL: localDocling.base,
        READEVA_MINIMAX_BASE_URL: `${localMinimax.base}/v1`,
        MINIMAX_API_KEY: '',
      },
    });
    try {
      const res = await fetch(`${localService.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const localDocId = (await res.json()).document.id;
      await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`, { method: 'POST' });
      await expect
        .poll(async () => {
          const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`);
          return (await r.json()).status;
        })
        .toBe('succeeded');
      const localParseId = (
        await (await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse/result`)).json()
      ).parse.parseId;
      const res2 = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/word-lookup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: 'provenance', parseId: localParseId }),
      });
      expect(res2.status).toBe(503);
      const body = await res2.json();
      expect(body.error).toBe('translation service not configured');
      // 该独立服务未准备词典：503 必须保留已算出的词典故障说明（R1 Standards B2 附带）。
      expect(body.dictionaryError).toBe('dictionary data not prepared');
    } finally {
      await stopService(localService);
      await localDocling.close();
      await localMinimax.close();
    }
  });

  test('词典未收录且 LLM 未配置（词典已准备）：503 且 dictionaryError 为空', async () => {
    const localMinimax = await startMockMinimax();
    const localDocling = await startMockDocling({});
    const localDict = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-503-null-'));
    await buildDictionary({ csvPath: FIXTURE_CSV, outDir: localDict, minEntries: 1 });
    const localService = await startService({
      env: {
        READEVA_DOCLING_URL: localDocling.base,
        READEVA_MINIMAX_BASE_URL: `${localMinimax.base}/v1`,
        MINIMAX_API_KEY: '',
        READEVA_ECDICT_DIR: localDict,
      },
    });
    try {
      const res = await fetch(`${localService.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const localDocId = (await res.json()).document.id;
      await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`, { method: 'POST' });
      await expect
        .poll(async () => {
          const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`);
          return (await r.json()).status;
        })
        .toBe('succeeded');
      const localParseId = (
        await (await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse/result`)).json()
      ).parse.parseId;
      const res2 = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/word-lookup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ word: 'provenance', parseId: localParseId }),
      });
      expect(res2.status).toBe(503);
      const body = await res2.json();
      expect(body.error).toBe('translation service not configured');
      expect(body.dictionaryError).toBeNull(); // 词典已准备且只是未收录：无故障说明
    } finally {
      await stopService(localService);
      await localDocling.close();
      await localMinimax.close();
      fs.rmSync(localDict, { recursive: true, force: true });
    }
  });

  test('参数校验：缺 word/仅空白/缺 parseId → 400；parseId 不一致 → 409；未知文档 → 404', async () => {
    expect((await lookup({ word: '', parseId })).status).toBe(400);
    expect((await lookup({ word: '   ', parseId })).status).toBe(400);
    expect((await lookup({ word: 'cabin' })).status).toBe(400);
    const mismatch = await lookup({ word: 'cabin', parseId: 'deadbeef' });
    expect(mismatch.status).toBe(409);
    const res = await fetch(`${service.base}/api/documents/unknown/pages/1/word-lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ word: 'cabin', parseId }),
    });
    expect(res.status).toBe(404);
    const badPage = await fetch(`${service.base}/api/documents/${docId}/pages/99/word-lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ word: 'cabin', parseId }),
    });
    expect(badPage.status).toBe(400);
  });
});

test.describe('选文翻译预览端点（临时查询，不持久化）', () => {
  test('预览翻译成功：返回译文与引擎，默认中文，不写入任何译文', async () => {
    const callsBefore = minimax.chatCalls();
    const listBefore = await (
      await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
    ).json();
    const res = await preview({ parseId, text: 'The reading position of this document' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.text).toBe('【译】The reading position of this document');
    expect(body.model).toBe('MiniMax-M3.1-Flash');
    expect(body.targetLanguage).toBe('zh');
    expect(minimax.chatCalls()).toBe(callsBefore + 1);
    // 预览不落盘：GET translations 前后一致（无新增持久阅读产物）。
    const listAfter = await (
      await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)
    ).json();
    expect(listAfter).toEqual(listBefore);
    expect(listAfter.translations).toEqual([]);
  });

  test('重复预览不服务端缓存：每次预览一次上游调用（缓存由客户端会话负责）', async () => {
    const callsBefore = minimax.chatCalls();
    expect((await preview({ parseId, text: 'The reading position of this document' })).status).toBe(200);
    expect((await preview({ parseId, text: 'The reading position of this document' })).status).toBe(200);
    expect(minimax.chatCalls()).toBe(callsBefore + 2);
  });

  test('参数校验：缺 text/仅空白/超长/缺 parseId → 400；parseId 不一致 → 409', async () => {
    expect((await preview({ parseId, text: '' })).status).toBe(400);
    expect((await preview({ parseId, text: '   ' })).status).toBe(400);
    expect((await preview({ parseId, text: 'a'.repeat(20001) })).status).toBe(400);
    expect((await preview({ text: 'hello' })).status).toBe(400);
    expect((await preview({ parseId: 'deadbeef', text: 'hello' })).status).toBe(409);
  });

  test('LLM 失败：502 且零写入；LLM 未配置：503', async () => {
    minimax.setBehavior([{ mode: 'failure', httpStatus: 500, message: 'mock upstream down' }]);
    try {
      const res = await preview({ parseId, text: 'hello world' });
      expect(res.status).toBe(502);
      const list = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`)).json();
      expect(list.translations).toEqual([]);
    } finally {
      minimax.setBehavior(null);
    }
    const localMinimax = await startMockMinimax();
    const localDocling = await startMockDocling({});
    const localService = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const res = await fetch(`${localService.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const localDocId = (await res.json()).document.id;
      await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`, { method: 'POST' });
      await expect
        .poll(async () => {
          const r = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse`);
          return (await r.json()).status;
        })
        .toBe('succeeded');
      const localParseId = (
        await (await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/parse/result`)).json()
      ).parse.parseId;
      const res2 = await fetch(`${localService.base}/api/documents/${localDocId}/pages/1/selection-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parseId: localParseId, text: 'hello' }),
      });
      expect(res2.status).toBe(503);
    } finally {
      await stopService(localService);
      await localDocling.close();
      await localMinimax.close();
    }
  });

  test('未知文档 404；非法页码 400', async () => {
    const res = await fetch(`${service.base}/api/documents/unknown/pages/1/selection-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, text: 'hello' }),
    });
    expect(res.status).toBe(404);
    const badPage = await fetch(`${service.base}/api/documents/${docId}/pages/0/selection-preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parseId, text: 'hello' }),
    });
    expect(badPage.status).toBe(400);
  });
});
