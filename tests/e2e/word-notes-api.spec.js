import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');
const DEFAULT_DOC = path.resolve('tests/fixtures/docling/default-page.json');
const LAYOUT_DOC = path.resolve('tests/fixtures/docling/layout-page.json');
const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const TEST_KEY = 'test-word-notes-key';

/**
 * Issue #56 服务级黑盒：保存产物（单词释义）的存储契约。
 *
 * - POST 保存：仅成功结果由客户端显式保存；产物 SHA-256 仅由原文内容与结果内容
 *   的确定无歧义编码（JSON 数组序列化）产生——不含位置/锚点、时间与查询类型；
 *   同一保存集合内相同身份只有一块（重复保存返回原块与原插入位置），原文或
 *   结果不同可并存（含同文不同答案）。
 * - GET 取回：按当前页 parseId 读取，重启后恢复。
 * - DELETE 删除：逐块删除（query 参数兜底），parseId 不一致 409。
 * - 生命周期：解析替换清除旧 parseId 绑定产物、文档删除移除目录、成果包导出
 *   导入往返与旧格式兼容（无 wordNotes 字段的旧成果包可导入，不接纳错配）。
 * - 并发写入：同文件串行链合并不丢条目（HTTP 黑盒断言）。
 */
test.describe.configure({ mode: 'serial' });

let service;
let docling;
let minimax;
let docId;
let dictDir;
let parseId;

/** 已文档化的身份编码：JSON.stringify([sourceText, resultText]) 的 SHA-256。 */
function expectedIdentity(sourceText, resultText) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([sourceText, resultText]))
    .digest('hex');
}

test.beforeAll(async () => {
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-notes-'));
  await buildDictionary({ csvPath: FIXTURE_CSV, outDir: dictDir, minEntries: 1 });
  minimax = await startMockMinimax();
  docling = await startMockDocling({ byPage: { 1: DEFAULT_DOC, 4: LAYOUT_DOC } });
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
  for (const page of [1, 4]) {
    await fetch(`${service.base}/api/documents/${docId}/pages/${page}/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/${page}/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
  }
  parseId = (await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()).parse
    .parseId;
});

test.afterAll(async () => {
  await stopService(service);
  if (docling) await docling.close();
  if (minimax) await minimax.close();
  fs.rmSync(dictDir, { recursive: true, force: true });
});

const notesUrl = (page = 1) => `${service.base}/api/documents/${docId}/pages/${page}/word-notes`;
const saveNote = (body, page = 1) =>
  fetch(notesUrl(page), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const listNotes = async (page = 1) => {
  const res = await fetch(notesUrl(page));
  return { status: res.status, body: await res.json() };
};
const deleteNote = (noteId, parseIdValue, page = 1) =>
  fetch(`${notesUrl(page)}/${noteId}?parseId=${encodeURIComponent(parseIdValue)}`, {
    method: 'DELETE',
  });

/** 第 4 页（布局解析）的 parseId，供跨页/替换用例使用。 */
let parseId4;

test.describe('保存产物身份与去重（SHA-256 仅由原文与结果内容产生）', () => {
  test('保存成功：201，note 字段齐备，身份等于已文档化编码的字面向量', async () => {
    const res = await saveNote({
      parseId,
      word: 'cabin',
      resultText: '客舱，船舱',
      kind: 'dictionary',
      anchorUnitId: 't5',
      sourceRanges: [{ unitId: 't5', textStart: 40, textEnd: 45 }],
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.saved).toBe(true);
    expect(body.duplicated).toBeUndefined();
    const note = body.note;
    expect(note.id).toBe(expectedIdentity('cabin', '客舱，船舱'));
    expect(note.id).toMatch(/^[0-9a-f]{64}$/);
    expect(note.documentId).toBe(docId);
    expect(note.parseId).toBe(parseId);
    expect(note.page).toBe(1);
    expect(note.sourceText).toBe('cabin');
    expect(note.resultText).toBe('客舱，船舱');
    expect(note.kind).toBe('dictionary');
    expect(note.anchorUnitId).toBe('t5');
    expect(note.sourceRanges).toEqual([{ unitId: 't5', textStart: 40, textEnd: 45 }]);
    expect(typeof note.createdAt).toBe('string');
    const list = await listNotes();
    expect(list.body.parseId).toBe(parseId);
    expect(list.body.notes).toHaveLength(1);
    expect(list.body.notes[0].id).toBe(note.id);
  });

  test('重复保存：200 duplicated，返回原块与原插入位置（锚点保持首次保存值）', async () => {
    // 相同原文与结果、不同位置（另一单元锚点与范围）→ 同一产物，保留原位置。
    const res = await saveNote({
      parseId,
      word: 'cabin',
      resultText: '客舱，船舱',
      kind: 'dictionary',
      anchorUnitId: 't7',
      sourceRanges: [{ unitId: 't7', textStart: 3, textEnd: 8 }],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.saved).toBe(false);
    expect(body.duplicated).toBe(true);
    expect(body.note.id).toBe(expectedIdentity('cabin', '客舱，船舱'));
    expect(body.note.anchorUnitId).toBe('t5'); // 原插入位置不被后保存的锚点覆盖
    expect(body.note.sourceRanges).toEqual([{ unitId: 't5', textStart: 40, textEnd: 45 }]);
    const list = await listNotes();
    expect(list.body.notes).toHaveLength(1);
  });

  test('身份不含查询类型与时间：kind/模型不同、多次保存同内容均命中同一产物', async () => {
    const res = await saveNote({
      parseId,
      word: 'cabin',
      resultText: '客舱，船舱',
      kind: 'llm',
      model: 'MiniMax-M3.1-Flash',
      anchorUnitId: 't6',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicated).toBe(true);
    expect(body.note.id).toBe(expectedIdentity('cabin', '客舱，船舱'));
    expect(body.note.kind).toBe('dictionary'); // 保留首次保存的展示标注
    const again = await saveNote({
      parseId,
      word: 'cabin',
      resultText: '客舱，船舱',
      kind: 'dictionary',
      anchorUnitId: 't5',
    });
    expect(again.status).toBe(200);
    expect((await again.json()).duplicated).toBe(true);
    expect((await listNotes()).body.notes).toHaveLength(1);
  });

  test('不同结果并存（同文不同答案）：新身份 201，保存顺序保留', async () => {
    const first = await saveNote({
      parseId,
      word: 'provenance',
      resultText: '【释】origin or source of something',
      kind: 'llm',
      model: 'MiniMax-M3.1-Flash',
      anchorUnitId: 't5',
    });
    expect(first.status).toBe(201);
    const second = await saveNote({
      parseId,
      word: 'provenance',
      resultText: '【释】a different explanation',
      kind: 'llm',
      model: 'MiniMax-M3.1-Flash',
      anchorUnitId: 't5',
    });
    expect(second.status).toBe(201);
    const list = await listNotes();
    expect(list.body.notes).toHaveLength(3);
    expect(list.body.notes[1].id).toBe(expectedIdentity('provenance', '【释】origin or source of something'));
    expect(list.body.notes[2].id).toBe(expectedIdentity('provenance', '【释】a different explanation'));
  });

  test('不同原文相同结果并存：不同身份各自成块（身份按字面内容，不归一化）', async () => {
    const a = await saveNote({
      parseId,
      word: 'harbor',
      resultText: '港口',
      kind: 'dictionary',
      anchorUnitId: 't5',
    });
    const b = await saveNote({
      parseId,
      word: 'Harbor',
      resultText: '港口',
      kind: 'dictionary',
      anchorUnitId: 't5',
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((await a.json()).note.id).not.toBe((await b.json()).note.id);
    // 大小写不同的原文内容不同 → 并存；已保存的 'cabin' 同内容再次保存仍命中同一产物。
    const cabinAgain = await saveNote({
      parseId,
      word: 'cabin',
      resultText: '客舱，船舱',
      kind: 'dictionary',
      anchorUnitId: 't9',
    });
    expect(cabinAgain.status).toBe(200);
    expect((await listNotes()).body.notes).toHaveLength(5);
  });
});

test.describe('参数校验与解析绑定', () => {
  test('非法参数 400：缺 word/空白/缺结果/空白结果/kind 非法/缺 parseId/锚点非法/范围非法/超长', async () => {
    expect(
      (await saveNote({ parseId, word: '', resultText: 'x', kind: 'dictionary', anchorUnitId: 't5' })).status,
    ).toBe(400);
    expect(
      (await saveNote({ parseId, word: '   ', resultText: 'x', kind: 'dictionary', anchorUnitId: 't5' }))
        .status,
    ).toBe(400);
    expect(
      (await saveNote({ parseId, word: 'cabin', resultText: '', kind: 'dictionary', anchorUnitId: 't5' }))
        .status,
    ).toBe(400);
    expect(
      (await saveNote({ parseId, word: 'cabin', resultText: '  ', kind: 'dictionary', anchorUnitId: 't5' }))
        .status,
    ).toBe(400);
    expect(
      (await saveNote({ parseId, word: 'cabin', resultText: 'x', kind: 'nope', anchorUnitId: 't5' })).status,
    ).toBe(400);
    expect(
      (await saveNote({ word: 'cabin', resultText: 'x', kind: 'dictionary', anchorUnitId: 't5' })).status,
    ).toBe(400);
    expect(
      (
        await saveNote({
          parseId,
          word: 'cabin',
          resultText: 'x',
          kind: 'dictionary',
          anchorUnitId: 'bad id!',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await saveNote({
          parseId,
          word: 'cabin',
          resultText: 'x',
          kind: 'dictionary',
          anchorUnitId: 't5',
          sourceRanges: 'nope',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await saveNote({
          parseId,
          word: 'cabin',
          resultText: 'x',
          kind: 'dictionary',
          anchorUnitId: 't5',
          sourceRanges: [{ unitId: 't5', textStart: -1, textEnd: 3 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await saveNote({
          parseId,
          word: 'cabin',
          resultText: 'x'.repeat(20001),
          kind: 'dictionary',
          anchorUnitId: 't5',
        })
      ).status,
    ).toBe(400);
    // 校验失败零写入。
    expect((await listNotes()).body.notes).toHaveLength(5);
  });

  test('parseId 绑定：不一致 409（含解析不可用）；未知文档 404；非法页码 400', async () => {
    expect(
      (
        await saveNote({
          parseId: 'deadbeef',
          word: 'cabin',
          resultText: 'x',
          kind: 'dictionary',
          anchorUnitId: 't5',
        })
      ).status,
    ).toBe(409);
    const res = await fetch(`${service.base}/api/documents/unknown/pages/1/word-notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parseId,
        word: 'cabin',
        resultText: 'x',
        kind: 'dictionary',
        anchorUnitId: 't5',
      }),
    });
    expect(res.status).toBe(404);
    expect(
      (
        await saveNote(
          { parseId, word: 'cabin', resultText: 'x', kind: 'dictionary', anchorUnitId: 't5' },
          99,
        )
      ).status,
    ).toBe(400);
    // 解析不可用（第 2 页从未解析）：409 而非写入。
    expect(
      (await saveNote({ parseId, word: 'cabin', resultText: 'x', kind: 'dictionary', anchorUnitId: 't5' }, 2))
        .status,
    ).toBe(409);
  });

  test('GET 语义：未解析页 parseId null 且空集合；解析页返回绑定集合', async () => {
    const empty = await listNotes(2);
    expect(empty.body).toEqual({ page: 2, parseId: null, notes: [] });
    const populated = await listNotes(1);
    expect(populated.body.parseId).toBe(parseId);
    expect(populated.body.notes.length).toBeGreaterThan(0);
    const unknown = await fetch(`${service.base}/api/documents/unknown/pages/1/word-notes`);
    expect(unknown.status).toBe(404);
  });
});

test.describe('逐块删除', () => {
  test('删除成功 200 并落盘；再次删除 404；query 参数兜底（无 body）', async () => {
    const list = await listNotes();
    const target = list.body.notes[0];
    const res = await deleteNote(target.id, parseId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deleted).toBe(true);
    expect(body.note.id).toBe(target.id);
    expect((await listNotes()).body.notes.map((n) => n.id)).not.toContain(target.id);
    // 重复删除同一块：404（未知来源）。
    expect((await deleteNote(target.id, parseId)).status).toBe(404);
    // 无 body、仅 query 参数（CODING_STANDARDS §7 兜底）：删除仍可用。
    const other = (await listNotes()).body.notes[0];
    const viaQuery = await deleteNote(other.id, parseId);
    expect(viaQuery.status).toBe(200);
  });

  test('删除校验：非法 noteId 400、缺 parseId 400、parseId 不一致 409、未知文档 404', async () => {
    expect((await deleteNote('not-a-hash', parseId)).status).toBe(400);
    expect(
      (await fetch(`${notesUrl()}/${expectedIdentity('cabin', '客舱，船舱')}`, { method: 'DELETE' })).status,
    ).toBe(400);
    expect((await deleteNote(expectedIdentity('cabin', '客舱，船舱'), 'deadbeef')).status).toBe(409);
    const res = await fetch(`${service.base}/api/documents/unknown/pages/1/word-notes/x?parseId=${parseId}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
    // 以上全部零写入。
    const before = (await listNotes()).body.notes.map((n) => n.id);
    expect(before).toHaveLength(3);
  });
});

test.describe('持久生命周期', () => {
  test('重启服务后恢复全部保存产物（服务端真源）', async () => {
    const before = await listNotes();
    await stopService(service);
    service = await startService({
      dataDir: service.dataDir,
      env: {
        READEVA_DOCLING_URL: docling.base,
        READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
        MINIMAX_API_KEY: TEST_KEY,
        READEVA_ECDICT_DIR: dictDir,
      },
    });
    const after = await listNotes();
    expect(after.body.parseId).toBe(before.body.parseId);
    expect(after.body.notes).toEqual(before.body.notes);
  });

  test('解析替换：新 parseId 生效后旧绑定产物真删，新集合为空', async () => {
    parseId4 = (await (await fetch(`${service.base}/api/documents/${docId}/pages/4/parse/result`)).json())
      .parse.parseId;
    // 第 4 页保存一块，随后以不同内容重新解析（layout → default）。
    const res = await saveNote(
      { parseId: parseId4, word: 'layout', resultText: '【释】x', kind: 'llm', anchorUnitId: 't5' },
      4,
    );
    expect(res.status).toBe(201);
    const beforeDir = fs.readdirSync(path.join(service.dataDir, 'word-notes', docId));
    expect(beforeDir).toContain(`${parseId4}.json`);

    docling.setBehavior([{ mode: 'success', document: DEFAULT_DOC }]);
    try {
      await fetch(`${service.base}/api/documents/${docId}/pages/4/reparse`, { method: 'POST' });
      await expect
        .poll(async () => {
          const r = await fetch(`${service.base}/api/documents/${docId}/pages/4/parse`);
          return (await r.json()).status;
        })
        .toBe('succeeded');
      const newParseId = (
        await (await fetch(`${service.base}/api/documents/${docId}/pages/4/parse/result`)).json()
      ).parse.parseId;
      expect(newParseId).not.toBe(parseId4);
      const list = await listNotes(4);
      expect(list.body.parseId).not.toBe(parseId4);
      expect(list.body.notes).toEqual([]);
      // 旧 parseId 绑定文件已被替换流程真删（重启后也不存在）。
      const afterDir = fs.readdirSync(path.join(service.dataDir, 'word-notes', docId));
      expect(afterDir).not.toContain(`${parseId4}.json`);
    } finally {
      docling.setBehavior(null);
    }
    // 第 1 页产物不受其他页替换影响。
    expect((await listNotes()).body.notes).toHaveLength(3);
  });

  test('文档删除联动：word-notes 目录随文档删除移除；同内容重新导入为全新空集合', async () => {
    const res = await fetch(`${service.base}/api/documents/${docId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(service.dataDir, 'word-notes', docId))).toBe(false);
    // 同内容 PDF 重新导入：全新文档，无残留产物。
    const reimport = await fetch(`${service.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    docId = (await reimport.json()).document.id;
    await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/1/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
    parseId = (await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json())
      .parse.parseId;
    const list = await listNotes();
    expect(list.body.notes).toEqual([]);
    // 目录随首次保存重建。
    const save = await saveNote({
      parseId,
      word: 'identity',
      resultText: '【释】who someone is',
      kind: 'llm',
      model: 'MiniMax-M3.1-Flash',
      anchorUnitId: 'b1',
    });
    expect(save.status).toBe(201);
  });
});

test.describe('并发写入一致性（HTTP 黑盒）', () => {
  test('并发保存不同内容：串行链合并不丢条目，落盘文件合法', async () => {
    const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
    const results = await Promise.all(
      words.map((word) =>
        saveNote({
          parseId,
          word,
          resultText: `【释】${word}`,
          kind: 'llm',
          model: 'MiniMax-M3.1-Flash',
          anchorUnitId: 'b1',
        }),
      ),
    );
    for (const res of results) expect(res.status).toBe(201);
    const list = await listNotes();
    const ids = list.body.notes.map((n) => n.id);
    for (const word of words) {
      expect(ids).toContain(expectedIdentity(word, `【释】${word}`));
    }
    // 落盘文件本身为合法 JSON（黑盒证据：串行链未写坏文件）。
    const file = path.join(service.dataDir, 'word-notes', docId, `${parseId}.json`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(record.parseId).toBe(parseId);
    expect(Object.keys(record.notes)).toHaveLength(list.body.notes.length);
  });

  test('并发保存相同内容：仅一次落盘，其余返回 duplicated', async () => {
    const payload = {
      parseId,
      word: 'concurrent',
      resultText: '【释】same answer',
      kind: 'llm',
      anchorUnitId: 'b1',
    };
    const results = await Promise.all([
      saveNote(payload),
      saveNote(payload),
      saveNote(payload),
      saveNote(payload),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 201]);
    const bodies = await Promise.all(results.map((r) => r.json()));
    const ids = new Set(bodies.map((b) => b.note.id));
    expect(ids.size).toBe(1);
    expect(bodies.filter((b) => b.saved === true)).toHaveLength(1);
    const list = await listNotes();
    expect(list.body.notes.filter((n) => n.sourceText === 'concurrent')).toHaveLength(1);
  });
});

test.describe('成果包导出导入（Issue #56 纳入既有规则）', () => {
  test('导出包含 wordNotes；导入第二服务恢复同身份与锚点', async () => {
    // 准备一条译文（旧成果可用性断言用）+ 已有保存产物。
    const tr = await fetch(`${service.base}/api/documents/${docId}/pages/1/translations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parseId,
        source: { kind: 'selection', text: 'The document is stored per content identity' },
      }),
    });
    expect(tr.status).toBe(201);

    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    expect(bundleRes.status).toBe(200);
    const bundle = await bundleRes.json();
    const page1 = bundle.pages.find((p) => p.page === 1);
    expect(Array.isArray(page1.wordNotes)).toBe(true);
    const exportedIds = page1.wordNotes.map((n) => n.id);
    expect(exportedIds).toContain(expectedIdentity('identity', '【释】who someone is'));
    expect(exportedIds).toContain(expectedIdentity('concurrent', '【释】same answer'));

    // 独立第二服务（同内容 PDF → 同文档身份），导入覆盖。
    const localDocling = await startMockDocling({});
    const second = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const imp = await fetch(`${second.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const secondDocId = (await imp.json()).document.id;
      expect(secondDocId).toBe(docId);
      const inspectRes = await fetch(`${second.base}/api/documents/${docId}/bundle/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bundle),
      });
      expect(inspectRes.status).toBe(200);
      const applyRes = await fetch(`${second.base}/api/documents/${docId}/bundle/import?mode=overwrite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bundle),
      });
      expect(applyRes.status).toBe(200);
      const applied = await applyRes.json();
      expect(applied.wordNotesWritten).toBe(page1.wordNotes.length);
      // 产物与译文均恢复（同身份、同锚点）。
      const notesRes = await fetch(`${second.base}/api/documents/${docId}/pages/1/word-notes`);
      const notesBody = await notesRes.json();
      expect(notesBody.parseId).toBe(parseId);
      expect(notesBody.notes.map((n) => n.id).sort()).toEqual(exportedIds.sort());
      expect(notesBody.notes[0].anchorUnitId).toBeTruthy();
      const trRes = await fetch(`${second.base}/api/documents/${docId}/pages/1/translations`);
      expect((await trRes.json()).translations).toHaveLength(1);
    } finally {
      await stopService(second);
      await localDocling.close();
    }
  });

  test('旧格式兼容：无 wordNotes 字段的成果包可导入，既有译文恢复、产物为空', async () => {
    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    const bundle = await bundleRes.json();
    // 模拟 #56 之前导出的成果包：剥离 wordNotes 字段。
    for (const page of bundle.pages) delete page.wordNotes;
    const localDocling = await startMockDocling({});
    const third = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const imp = await fetch(`${third.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const thirdDocId = (await imp.json()).document.id;
      const applyRes = await fetch(`${third.base}/api/documents/${thirdDocId}/bundle/import?mode=overwrite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bundle),
      });
      expect(applyRes.status).toBe(200);
      expect((await applyRes.json()).wordNotesWritten).toBe(0);
      const notesRes = await fetch(`${third.base}/api/documents/${thirdDocId}/pages/1/word-notes`);
      expect((await notesRes.json()).notes).toEqual([]);
      const trRes = await fetch(`${third.base}/api/documents/${thirdDocId}/pages/1/translations`);
      expect((await trRes.json()).translations).toHaveLength(1); // 既有译文不受新字段影响
    } finally {
      await stopService(third);
      await localDocling.close();
    }
  });

  test('错配不接纳：wordNotes parseId 与页身份不一致 / 身份非法 / 重复条目 → 400 零写入', async () => {
    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    const bundle = await bundleRes.json();
    const localDocling = await startMockDocling({});
    const fourth = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const imp = await fetch(`${fourth.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const fourthDocId = (await imp.json()).document.id;
      const apply = async (payload) =>
        fetch(`${fourth.base}/api/documents/${fourthDocId}/bundle/import?mode=overwrite`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });

      const mismatched = JSON.parse(JSON.stringify(bundle));
      mismatched.pages[0].wordNotes[0].parseId = 'deadbeef';
      expect((await apply(mismatched)).status).toBe(400);

      const badId = JSON.parse(JSON.stringify(bundle));
      badId.pages[0].wordNotes[0].id = 'not-a-hash';
      expect((await apply(badId)).status).toBe(400);

      const duplicated = JSON.parse(JSON.stringify(bundle));
      duplicated.pages[0].wordNotes.push(duplicated.pages[0].wordNotes[0]);
      expect((await apply(duplicated)).status).toBe(400);

      const badAnchor = JSON.parse(JSON.stringify(bundle));
      badAnchor.pages[0].wordNotes[0].anchorUnitId = '';
      expect((await apply(badAnchor)).status).toBe(400);

      const badResult = JSON.parse(JSON.stringify(bundle));
      badResult.pages[0].wordNotes[0].resultText = '';
      expect((await apply(badResult)).status).toBe(400);

      // 全部错误匹配零写入：产物集合保持为空。
      const notesRes = await fetch(`${fourth.base}/api/documents/${fourthDocId}/pages/1/word-notes`);
      expect((await notesRes.json()).notes).toEqual([]);
    } finally {
      await stopService(fourth);
      await localDocling.close();
    }
  });

  test('覆盖导入整体替换：旧 parseId 绑定产物随替换清除，仅剩包内产物', async () => {
    // 本地文档在第 1 页已有产物（identity/concurrent），包内第 1 页产物集合与之不同：
    // 用「先保存额外一块 → 用不含该块的既有 bundle 覆盖导入」验证旧绑定清除。
    const extra = await saveNote({
      parseId,
      word: 'extra',
      resultText: '【释】to be replaced',
      kind: 'llm',
      anchorUnitId: 'b2',
    });
    expect(extra.status).toBe(201);
    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    const bundle = await bundleRes.json();
    // 覆盖导入到第二服务（先导入一次带 extra 的包，再用不含 extra 的旧快照覆盖）。
    const localDocling = await startMockDocling({});
    const fifth = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const imp = await fetch(`${fifth.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const fifthDocId = (await imp.json()).document.id;
      const apply = (payload) =>
        fetch(`${fifth.base}/api/documents/${fifthDocId}/bundle/import?mode=overwrite`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      expect((await apply(bundle)).status).toBe(200);
      // 剥离 extra 后的旧快照覆盖：extra 不应存活。
      const trimmed = JSON.parse(JSON.stringify(bundle));
      trimmed.pages[0].wordNotes = trimmed.pages[0].wordNotes.filter(
        (n) => n.id !== expectedIdentity('extra', '【释】to be replaced'),
      );
      expect(trimmed.pages[0].wordNotes.length).toBeGreaterThan(0);
      expect((await apply(trimmed)).status).toBe(200);
      const notesRes = await fetch(`${fifth.base}/api/documents/${fifthDocId}/pages/1/word-notes`);
      const notes = (await notesRes.json()).notes;
      expect(notes.map((n) => n.id)).not.toContain(expectedIdentity('extra', '【释】to be replaced'));
      expect(notes.length).toBe(trimmed.pages[0].wordNotes.length);
    } finally {
      await stopService(fifth);
      await localDocling.close();
    }
  });
});

test.describe('产物内容身份重算：导入不接受身份不一致的产物', () => {
  /** 独立目标服务：导入同内容 PDF（同文档身份）后应用成果包。 */
  async function startImportTarget() {
    const localDocling = await startMockDocling({});
    const target = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    const imp = await fetch(`${target.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
      body: fs.readFileSync(FIXTURE_A),
    });
    const targetDocId = (await imp.json()).document.id;
    const apply = (payload) =>
      fetch(`${target.base}/api/documents/${targetDocId}/bundle/import?mode=overwrite`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    return { localDocling, target, targetDocId, apply };
  }

  /** 主服务第 1 页至少持有一个产物（串行前置已满足；独立运行时自行补一个）。 */
  async function ensurePage1Note() {
    const existing = await (await fetch(`${service.base}/api/documents/${docId}/pages/1/word-notes`)).json();
    if (existing.notes.length > 0) return;
    const parseId1 = (
      await (await fetch(`${service.base}/api/documents/${docId}/pages/1/parse/result`)).json()
    ).parse.parseId;
    const seed = await fetch(`${service.base}/api/documents/${docId}/pages/1/word-notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parseId: parseId1,
        word: 'seednote',
        resultText: '【释】seeded for identity regression',
        kind: 'llm',
        anchorUnitId: 't5',
      }),
    });
    expect(seed.status).toBe(201);
  }

  test('伪造合法形态 id（64hex 但非 noteIdentity 重算值）→ 400 且零写入（含后续合法页不部分写入）', async () => {
    // 串行前置用例删除文档后仅第 1 页有解析：补齐第 4 页，保证包内存在「合法产物页 + 伪造页」
    // 两页结构——若校验与写入交错，前面的合法页会先落盘；修复必须整体校验先行，任何写入都不发生。
    await ensurePage1Note();
    await fetch(`${service.base}/api/documents/${docId}/pages/4/parse`, { method: 'POST' });
    await expect
      .poll(async () => {
        const r = await fetch(`${service.base}/api/documents/${docId}/pages/4/parse`);
        return (await r.json()).status;
      })
      .toBe('succeeded');
    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    const bundle = await bundleRes.json();
    const page1 = bundle.pages.find((p) => p.page === 1);
    expect(page1.wordNotes.length).toBeGreaterThan(0);
    const lastPage = bundle.pages[bundle.pages.length - 1];
    expect(lastPage.page).not.toBe(1); // 多页包：伪造条目放在合法产物页之后
    lastPage.wordNotes = [
      {
        id: 'f'.repeat(64), // 形态合法（64 位十六进制），但不等于 noteIdentity(sourceText, resultText)
        sourceText: 'forged',
        resultText: '【释】forged content',
        kind: 'llm',
        anchorUnitId: 't5',
      },
    ];
    const { localDocling, target, targetDocId, apply } = await startImportTarget();
    try {
      const res = await apply(bundle);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('身份不一致');
      // 零写入：伪造页与全部合法页（第 1 页既有产物与译文）都未落盘。
      for (const page of bundle.pages) {
        const notesRes = await fetch(
          `${target.base}/api/documents/${targetDocId}/pages/${page.page}/word-notes`,
        );
        expect((await notesRes.json()).notes).toEqual([]);
        const trRes = await fetch(
          `${target.base}/api/documents/${targetDocId}/pages/${page.page}/translations`,
        );
        expect((await trRes.json()).translations).toEqual([]);
      }
    } finally {
      await stopService(target);
      await localDocling.close();
    }
  });

  test('合法导入后同内容保存仍去重：POST 命中导入产物（同身份 duplicated，不产生第二块）', async () => {
    await ensurePage1Note();
    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    const bundle = await bundleRes.json();
    const page1 = bundle.pages.find((p) => p.page === 1);
    expect(page1.wordNotes.length).toBeGreaterThan(0);
    const sample = page1.wordNotes[0];
    const { localDocling, target, targetDocId, apply } = await startImportTarget();
    try {
      const res = await apply(bundle);
      expect(res.status).toBe(200);
      expect((await res.json()).wordNotesWritten).toBe(
        bundle.pages.reduce((sum, p) => sum + (p.wordNotes?.length ?? 0), 0),
      );
      // 同原文同结果显式保存：命中导入产物（身份一致）→ duplicated，集合不新增。
      const saveRes = await fetch(`${target.base}/api/documents/${targetDocId}/pages/1/word-notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          parseId: page1.parseId,
          word: sample.sourceText,
          resultText: sample.resultText,
          kind: sample.kind,
          anchorUnitId: sample.anchorUnitId,
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedBody = await saveRes.json();
      expect(savedBody.duplicated).toBe(true);
      expect(savedBody.saved).toBe(false);
      expect(savedBody.note.id).toBe(sample.id);
      const listRes = await fetch(`${target.base}/api/documents/${targetDocId}/pages/1/word-notes`);
      expect((await listRes.json()).notes).toHaveLength(page1.wordNotes.length);
    } finally {
      await stopService(target);
      await localDocling.close();
    }
  });
});

test.describe('选文译文保存（Issue #57）：复用保存产物契约', () => {
  // 串行前置：主服务第 1 页已解析（parseId 为重导入后当前身份），既有产物集合
  // 来自前序用例；本组用例均以自身原文/结果身份断言，不依赖具体计数。

  test('保存选文译文：kind=translation 201，sourceText 规范字段（word 别名等价），targetLanguage 注记落盘', async () => {
    const sourceText = 'The document is stored per content identity';
    const resultText = '【译】文档按内容身份存储';
    const res = await saveNote({
      parseId,
      sourceText,
      resultText,
      kind: 'translation',
      model: 'MiniMax-M3.1-Flash',
      targetLanguage: 'zh',
      anchorUnitId: 'b2',
      sourceRanges: [{ unitId: 'b2', textStart: 0, textEnd: 20 }],
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.saved).toBe(true);
    expect(body.duplicated).toBeUndefined();
    const note = body.note;
    expect(note.id).toBe(expectedIdentity(sourceText, resultText));
    expect(note.sourceText).toBe(sourceText);
    expect(note.resultText).toBe(resultText);
    expect(note.kind).toBe('translation');
    expect(note.model).toBe('MiniMax-M3.1-Flash');
    expect(note.targetLanguage).toBe('zh');
    expect(note.anchorUnitId).toBe('b2');
    expect(note.sourceRanges).toEqual([{ unitId: 'b2', textStart: 0, textEnd: 20 }]);

    // word 别名（#56 单词释义既有字段）与 sourceText 等价：同原文同结果命中同一产物。
    const alias = await saveNote({
      parseId,
      word: sourceText,
      resultText,
      kind: 'translation',
      anchorUnitId: 'b3',
    });
    expect(alias.status).toBe(200);
    expect((await alias.json()).duplicated).toBe(true);
    expect((await listNotes()).body.notes.filter((n) => n.id === note.id)).toHaveLength(1);
  });

  test('身份不含查询类型：译文与释义同原文同结果跨种类命中同一产物（kind 仅展示标注）', async () => {
    const first = await saveNote({
      parseId,
      sourceText: 'cross kind source',
      resultText: '【译】same content result',
      kind: 'translation',
      anchorUnitId: 'b2',
    });
    expect(first.status).toBe(201);
    expect((await first.json()).note.kind).toBe('translation');
    // 同原文同结果改以单词释义种类保存：身份一致 → duplicated，保留首次种类。
    const second = await saveNote({
      parseId,
      word: 'cross kind source',
      resultText: '【译】same content result',
      kind: 'dictionary',
      anchorUnitId: 'b3',
    });
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.duplicated).toBe(true);
    expect(body.note.id).toBe(expectedIdentity('cross kind source', '【译】same content result'));
    expect(body.note.kind).toBe('translation');
  });

  test('选文译文可并存：同原文不同结果 / 不同原文同结果各自成块', async () => {
    const first = await saveNote({
      parseId,
      sourceText: 'same source different results',
      resultText: '【译】第一版译文',
      kind: 'translation',
      anchorUnitId: 'b2',
    });
    expect(first.status).toBe(201);
    const second = await saveNote({
      parseId,
      sourceText: 'same source different results',
      resultText: '【译】第二版译文',
      kind: 'translation',
      anchorUnitId: 'b3',
    });
    expect(second.status).toBe(201);
    const third = await saveNote({
      parseId,
      sourceText: 'another selection text',
      resultText: '【译】第二版译文',
      kind: 'translation',
      anchorUnitId: 'b2',
    });
    expect(third.status).toBe(201);
    const ids = (await listNotes()).body.notes.map((n) => n.id);
    expect(ids).toContain(expectedIdentity('same source different results', '【译】第一版译文'));
    expect(ids).toContain(expectedIdentity('same source different results', '【译】第二版译文'));
    expect(ids).toContain(expectedIdentity('another selection text', '【译】第二版译文'));
  });

  test('成果包含 kind=translation 产物：导出→导入第二服务恢复同身份锚点范围；非法 kind/targetLanguage 400 零写入', async () => {
    // 跨单元范围（两个 unitId）与锚点（正文顺序最后被选单元 t6）随产物导出导入。
    const ranges = [
      { unitId: 't5', textStart: 0, textEnd: 10 },
      { unitId: 't6', textStart: 0, textEnd: 8 },
    ];
    const saved = await saveNote({
      parseId,
      sourceText: 'layout regions',
      resultText: '【译】layout regions',
      kind: 'translation',
      model: 'MiniMax-M3.1-Flash',
      targetLanguage: 'zh',
      anchorUnitId: 't6',
      sourceRanges: ranges,
    });
    expect(saved.status).toBe(201);
    const translationNoteId = (await saved.json()).note.id;
    expect(translationNoteId).toBe(expectedIdentity('layout regions', '【译】layout regions'));

    const bundleRes = await fetch(`${service.base}/api/documents/${docId}/bundle`);
    expect(bundleRes.status).toBe(200);
    const bundle = await bundleRes.json();
    const page1 = bundle.pages.find((p) => p.page === 1);
    const exported = page1.wordNotes.find((n) => n.id === translationNoteId);
    expect(exported.kind).toBe('translation');
    expect(exported.sourceRanges).toEqual(ranges);
    expect(exported.targetLanguage).toBe('zh');

    const localDocling = await startMockDocling({});
    const target = await startService({
      env: { READEVA_DOCLING_URL: localDocling.base, MINIMAX_API_KEY: '' },
    });
    try {
      const imp = await fetch(`${target.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const targetDocId = (await imp.json()).document.id;
      const apply = (payload) =>
        fetch(`${target.base}/api/documents/${targetDocId}/bundle/import?mode=overwrite`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      expect((await apply(bundle)).status).toBe(200);
      const notesRes = await fetch(`${target.base}/api/documents/${targetDocId}/pages/1/word-notes`);
      const notes = (await notesRes.json()).notes;
      const restored = notes.find((n) => n.id === translationNoteId);
      expect(restored.kind).toBe('translation');
      expect(restored.anchorUnitId).toBe('t6');
      expect(restored.sourceRanges).toEqual(ranges);
      expect(restored.targetLanguage).toBe('zh');

      // 错配不接纳：kind 非法 / targetLanguage 非法 → 400；零写入（集合不变）。
      const badKind = JSON.parse(JSON.stringify(bundle));
      badKind.pages[0].wordNotes.find((n) => n.id === translationNoteId).kind = 'nonsense';
      expect((await apply(badKind)).status).toBe(400);
      const badTarget = JSON.parse(JSON.stringify(bundle));
      badTarget.pages[0].wordNotes.find((n) => n.id === translationNoteId).targetLanguage = 42;
      expect((await apply(badTarget)).status).toBe(400);
      const afterRes = await fetch(`${target.base}/api/documents/${targetDocId}/pages/1/word-notes`);
      const after = (await afterRes.json()).notes;
      expect(after).toHaveLength(notes.length);
      expect(after.find((n) => n.id === translationNoteId)).toBeTruthy();
    } finally {
      await stopService(target);
      await localDocling.close();
    }
  });
});
