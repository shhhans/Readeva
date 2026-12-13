import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, stopService } from '../helpers/service.js';
import { startMockDocling } from '../helpers/mock-docling.js';
import { startMockMinimax } from '../helpers/mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

const FIXTURE_CSV = path.resolve('tests/fixtures/dict/ecdict-fixture.csv');
const FIXTURE_A = path.resolve('tests/fixtures/sample-a.pdf');

/**
 * Issue #7 后续收口（审核官非阻塞建议 ②–⑤）：卡片页脚真实 attribution、
 * 构建脚本对「下载到错误文件」更敏感、超长查询改「未收录」语义。
 *
 * 按父规格：自动化测试使用固定 ECDICT 结果——由 `scripts/build-dictionary.mjs`
 * 从小型固定 CSV（tests/fixtures/dict/ecdict-fixture.csv）构建临时词典目录，
 * 服务经 READEVA_ECDICT_DIR 指向它，**不依赖真实词典数据文件**；
 * 真实数据（约 63MB）由 Hans 下载与构建后人工验收。
 *
 * 覆盖：构建脚本（去重/排序/许可声明/CSV 校验）、词条查询 API（命中/未收录/
 * 未准备/非法参数/超长查询/归因字段）、选词查词浏览器流程（双击选词 → 查词 →
 * 卡片释义与元信息、真实归因页脚、未收录与未准备的明确反馈、工具条显隐）、
 * 无查词历史。查询为服务端纯本地文件操作（断网可查）。
 */
test.describe.configure({ mode: 'serial' });

let service;
let mock;
let minimax;
let docId;
let dictDir;

/** 固定样例 CSV 只有 9 条词条：构建校验的下限必须显式调低（正式数据远大于此）。 */
const FIXTURE_MIN_ENTRIES = 1;

/* ---------------- 构建脚本（无需服务） ---------------- */

test.describe('词典构建脚本', () => {
  test('从固定 CSV 构建：键去重、按字节序排序、许可声明落盘', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-build-'));
    const summary = await buildDictionary({
      csvPath: FIXTURE_CSV,
      outDir: out,
      minEntries: FIXTURE_MIN_ENTRIES,
    });
    expect(summary.entryCount).toBe(9); // 10 行数据 - 1 行重复（Identity）
    expect(summary.duplicates).toBe(1);
    // 固定样例本身格式健康：无字段数异常行、无告警。
    expect(summary.malformedRows).toBe(0);
    expect(summary.warnings).toEqual([]);

    const lines = fs
      .readFileSync(path.join(out, 'ecdict.entries.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(9);

    // 键按小写 UTF-8 字节序排序（与运行时二分查找一致）。
    const keys = lines.map((entry) => entry.word.toLowerCase());
    const sorted = [...keys.map((k) => Buffer.from(k))].sort(Buffer.compare);
    expect(keys.map((k) => Buffer.from(k))).toEqual(sorted);

    // 小写键去重：保留首个出现的词条。
    const identity = lines.find((entry) => entry.word === 'identity');
    expect(identity.translation).toContain('身份');
    expect(identity.translation).not.toContain('重复行');

    // ECDICT 格式细节：引号包裹字段内的逗号、字面 \n 分行、数字字段。
    const cabin = lines.find((entry) => entry.word === 'cabin');
    expect(cabin.phonetic).toBe("'kæbɪn");
    expect(cabin.definition).toContain('especially one built of wood');
    expect(cabin.translation.split('\n')).toHaveLength(2);
    expect(cabin.pos).toBe('n:8/v:2');
    expect(cabin.collins).toBe(3);
    expect(cabin.oxford).toBe(1);
    expect(cabin.tag).toBe('zk gk cet4 cet6 ky toefl');
    expect(cabin.bnc).toBe(4321);
    expect(cabin.frq).toBe(5678);
    expect(cabin.exchange).toBe('p:cabined/d:cabined/3:cabins/i:cabining');

    // 原始词形保留（大写）；词条可含空格/连字符/撇号；词首尾空白被修剪。
    expect(lines.find((entry) => entry.word === 'NASA')).toBeTruthy();
    expect(lines.find((entry) => entry.word === 'cabin pressure')).toBeTruthy();
    expect(lines.find((entry) => entry.word === '-gate')).toBeTruthy();
    expect(lines.find((entry) => entry.word === "'hood")).toBeTruthy();
    expect(lines.find((entry) => entry.word === 'revision')).toBeTruthy();

    // manifest：来源与许可声明（保留所需许可声明）。
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    expect(manifest.source).toBe('ECDICT');
    expect(manifest.entryCount).toBe(9);
    expect(manifest.license.name).toBe('MIT');
    expect(manifest.license.text).toContain('Permission is hereby granted');
    expect(manifest.license.dataSources).toContain('ECDICT');

    // 内存索引与词条文件一一对应：记录数一致。
    const bin = fs.readFileSync(path.join(out, 'ecdict.words.bin'));
    let count = 0;
    let pos = 0;
    while (pos < bin.length) {
      count += 1;
      pos += 1 + bin[pos] + 8;
    }
    expect(count).toBe(9);
  });

  test('缺 CSV 文件时构建失败并给出原因', async () => {
    await expect(
      buildDictionary({ csvPath: 'tests/fixtures/dict/not-exist.csv', outDir: os.tmpdir() }),
    ).rejects.toThrow(/ENOENT/);
  });

  test('词条数明显不足时构建失败（下载到截断/错误文件）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-short-'));
    const csv = path.join(dir, 'ecdict.csv');
    const out = path.join(dir, 'out');
    fs.writeFileSync(
      csv,
      [
        'word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio',
        'alpha,,"first",甲,,,,,,0,0,,,',
        'beta,,"second",乙,,,,,,0,0,,,',
        '',
      ].join('\n'),
    );
    await expect(buildDictionary({ csvPath: csv, outDir: out, minEntries: 1000 })).rejects.toThrow(
      /only 2 entries parsed/,
    );
    // 失败时不产出词典目录（不留下空词典/残缺词典）。
    expect(fs.existsSync(out)).toBe(false);
  });

  test('下载到 HTML 错误页时构建失败（不产出空词典）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-html-'));
    const csv = path.join(dir, 'ecdict.csv');
    const out = path.join(dir, 'out');
    fs.writeFileSync(csv, '<!DOCTYPE html>\n<html><body>404: Not Found</body></html>\n');
    await expect(buildDictionary({ csvPath: csv, outDir: out })).rejects.toThrow(/not a CSV file/);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('表头缺列时构建失败并说明缺了哪些列', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-header-'));
    const csv = path.join(dir, 'ecdict.csv');
    const out = path.join(dir, 'out');
    fs.writeFileSync(csv, 'word,phonetic,definition\nalpha,,"first"\n');
    await expect(
      buildDictionary({ csvPath: csv, outDir: out, minEntries: FIXTURE_MIN_ENTRIES }),
    ).rejects.toThrow(/unexpected csv header: missing column\(s\) translation/);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('表头列数不符时构建失败（拿到的不是 ECDICT 词条表）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-cols-'));
    const csv = path.join(dir, 'ecdict.csv');
    const out = path.join(dir, 'out');
    fs.writeFileSync(
      csv,
      [
        'word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail',
        'alpha,,"first",甲,,,,,,0,0,',
        '',
      ].join('\n'),
    );
    await expect(
      buildDictionary({ csvPath: csv, outDir: out, minEntries: FIXTURE_MIN_ENTRIES }),
    ).rejects.toThrow(/expected 13 columns/);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('个别数据行字段数异常：告警但照常构建（截断/拼接容错）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-warn-'));
    const csv = path.join(dir, 'ecdict.csv');
    const out = path.join(dir, 'out');
    fs.writeFileSync(
      csv,
      [
        'word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio',
        'alpha,,"first",甲,,,,,,0,0,,',
        // 少 2 列（截断/拼接错误的行）：不阻断构建，统计到告警里。
        'beta,,"second",乙,,,,,,0,0',
        'gamma,,"third",丙,,,,,,0,0,,',
        '',
      ].join('\n'),
    );
    const summary = await buildDictionary({
      csvPath: csv,
      outDir: out,
      minEntries: FIXTURE_MIN_ENTRIES,
    });
    expect(summary.entryCount).toBe(3);
    expect(summary.malformedRows).toBe(1);
    expect(summary.warnings).toHaveLength(1);
    expect(summary.warnings[0]).toContain('1/3 data rows');
    // manifest 记录校验信息，供排查与归因。
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    expect(manifest.validation.malformedRows).toBe(1);
    expect(manifest.validation.minEntries).toBe(FIXTURE_MIN_ENTRIES);
  });
});

/* ---------------- 共享服务（固定词典目录 + mock Docling） ---------------- */

test.beforeAll(async () => {
  dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-fixture-'));
  await buildDictionary({
    csvPath: FIXTURE_CSV,
    outDir: dictDir,
    minEntries: FIXTURE_MIN_ENTRIES,
  });
  // Issue #55 起：词典未收录/故障自动回退 LLM 解释（浏览器流程需要可控 mock MiniMax）。
  minimax = await startMockMinimax({
    translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
  });
  mock = await startMockDocling({});
  service = await startService({
    env: {
      READEVA_DOCLING_URL: mock.base,
      READEVA_ECDICT_DIR: dictDir,
      READEVA_MINIMAX_BASE_URL: `${minimax.base}/v1`,
      MINIMAX_API_KEY: 'test-key',
    },
  });
  const res = await fetch(`${service.base}/api/documents/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
    body: fs.readFileSync(FIXTURE_A),
  });
  expect(res.status).toBe(201);
  docId = (await res.json()).document.id;
});

test.afterAll(async () => {
  await stopService(service);
  if (mock) await mock.close();
  if (minimax) await minimax.close();
});

/* ---------------- 词条查询 API（服务级） ---------------- */

test.describe('ECDICT 词条查询 API', () => {
  test('词条命中：返回词典提供的释义等完整字段', async ({ request }) => {
    const res = await request.get(
      `${service.base}/api/dictionary/lookup?word=${encodeURIComponent('CABIN')}`,
    );
    expect(res.status()).toBe(200);
    const { entry } = await res.json();
    expect(entry.word).toBe('cabin');
    expect(entry.phonetic).toBe("'kæbɪn");
    expect(entry.translation).toContain('客舱，机舱');
    expect(entry.translation.split('\n')).toHaveLength(2);
    expect(entry.definition).toContain('a small house');
    expect(entry.pos).toBe('n:8/v:2');
    expect(entry.collins).toBe(3);
    expect(entry.oxford).toBe(1);
    expect(entry.tag).toBe('zk gk cet4 cet6 ky toefl');
    expect(entry.bnc).toBe(4321);
    expect(entry.frq).toBe(5678);
    expect(entry.exchange).toBe('p:cabined/d:cabined/3:cabins/i:cabining');
  });

  test('词条命中：响应携带真实归因（许可 + 上游数据来源）', async ({ request }) => {
    const res = await request.get(
      `${service.base}/api/dictionary/lookup?word=${encodeURIComponent('cabin')}`,
    );
    expect(res.status()).toBe(200);
    const body = await res.json();
    // 归因来自构建产物 manifest.json（固定样例 ECDICT 许可与来源声明）。
    expect(body.license.name).toBe('MIT');
    expect(body.license.url).toContain('skywind3000/ECDICT');
    expect(body.license.copyright).toContain('skywind3000');
    expect(body.dataSources).toContain('EDictAZ');
    expect(body.dataSources).toContain('cdict-1.0-1');
    expect(body.dataSources).toContain('BNC');
  });

  test('大小写/空白/首尾标点归一后仍命中', async ({ request }) => {
    const res = await request.get(
      `${service.base}/api/dictionary/lookup?word=${encodeURIComponent('  Cabin, ')}`,
    );
    expect(res.status()).toBe(200);
    expect((await res.json()).entry.word).toBe('cabin');
  });

  test('词组词条命中（含空格键）', async ({ request }) => {
    const res = await request.get(
      `${service.base}/api/dictionary/lookup?word=${encodeURIComponent('cabin pressure')}`,
    );
    expect(res.status()).toBe(200);
    expect((await res.json()).entry.word).toBe('cabin pressure');
  });

  test('大写词条以原始词形返回（NASA）', async ({ request }) => {
    const res = await request.get(`${service.base}/api/dictionary/lookup?word=${encodeURIComponent('nasa')}`);
    expect(res.status()).toBe(200);
    expect((await res.json()).entry.word).toBe('NASA');
  });

  test('撇号与连字符词条命中（ECDICT 收录 ’hood、-gate）', async ({ request }) => {
    for (const word of ["'hood", '-gate']) {
      const res = await request.get(`${service.base}/api/dictionary/lookup?word=${encodeURIComponent(word)}`);
      expect(res.status()).toBe(200);
      expect((await res.json()).entry.word).toBe(word);
    }
  });

  test('未收录词条：404 明确反馈', async ({ request }) => {
    const res = await request.get(
      `${service.base}/api/dictionary/lookup?word=${encodeURIComponent('zzznosuchword')}`,
    );
    expect(res.status()).toBe(404);
    expect(await res.json()).toEqual({ error: 'entry not found' });
  });

  test('非法参数：缺少 word / 仅空白 → 400', async ({ request }) => {
    expect((await request.get(`${service.base}/api/dictionary/lookup`)).status()).toBe(400);
    expect(
      (await request.get(`${service.base}/api/dictionary/lookup?word=${encodeURIComponent('   ')}`)).status(),
    ).toBe(400);
  });

  test('超长查询：与「未收录」同一语义（404），不再报非法参数', async ({ request }) => {
    const long = 'a'.repeat(81);
    const res = await request.get(`${service.base}/api/dictionary/lookup?word=${encodeURIComponent(long)}`);
    expect(res.status()).toBe(404);
    expect((await res.json()).error).toBe('entry not found');
  });

  test('解析服务不可用仍可查词（词典查询是纯本地文件操作，断网可查）', async () => {
    // 独立服务 + 独立 mock：关闭解析服务后查词仍命中，证明词典不依赖任何外部服务。
    const localMock = await startMockDocling({});
    const localService = await startService({
      env: { READEVA_DOCLING_URL: localMock.base, READEVA_ECDICT_DIR: dictDir },
    });
    try {
      await localMock.close();
      const res = await fetch(
        `${localService.base}/api/dictionary/lookup?word=${encodeURIComponent('pressure')}`,
      );
      expect(res.status).toBe(200);
      expect((await res.json()).entry.word).toBe('pressure');
    } finally {
      await stopService(localService);
    }
  });
});
/* ---------------- 浏览器流程（单击整词 → 查询浮层，Issue #55 交互） ---------------- */

/** 单击面板中的目标词（整词选择交互：单击选中并打开查询浮层）。 */
async function clickPanelWord(page, word, occurrence = 0) {
  const point = await page.evaluate(
    ({ target, occurrence }) => {
      const words = [...document.querySelectorAll('#parse-content .q-word')].filter(
        (node) => node.textContent === target,
      );
      const el = words[occurrence];
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },
    { target: word, occurrence },
  );
  expect(point, `面板中找不到目标词: ${word}`).not.toBeNull();
  await page.mouse.click(point.x, point.y);
}

test.describe('选词查词浏览器流程（查询浮层）', () => {
  async function openReader(page) {
    await page.goto(`${service.base}/#/read/${docId}`);
    await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#query-popover')).toBeHidden();
  }

  test('单击整词 → 查询浮层展示释义、音标、标签与元信息（选区保留）', async ({ page }) => {
    await openReader(page);
    await clickPanelWord(page, 'identity');

    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-kind')).toHaveText('查词');
    await expect(page.locator('#qp-source')).toHaveText('词典');
    await expect(page.locator('#qp-result .dict-word')).toHaveText('identity');
    await expect(page.locator('#qp-result .dict-phonetic')).toHaveText("aɪ'dentəti");
    await expect(page.locator('#qp-result .dict-text').first()).toContainText('身份');
    await expect(page.locator('#qp-result .dict-text').nth(1)).toContainText(
      'who or what a person or thing is',
    );
    await expect(page.locator('#qp-result .dict-tag')).toHaveText(['高考', '六级', '考研', '雅思']);
    await expect(page.locator('#qp-result .dict-facts')).toContainText('柯林斯 ★★');
    await expect(page.locator('#qp-result .dict-facts')).toContainText('牛津核心');
    // 选中高亮 + 原生选区（选文可正常复制）。
    await expect(page.locator('.q-word.q-selected')).toHaveCount(1);
    expect(await page.evaluate(() => window.getSelection().toString())).toBe('identity');
    await expect(page.locator('#qp-status')).toBeHidden();
  });

  test('浮层页脚展示真实归因（MIT 许可 + 上游数据来源）', async ({ page }) => {
    await openReader(page);
    await clickPanelWord(page, 'identity');
    await expect(page.locator('#query-popover')).toBeVisible();

    const footer = page.locator('#qp-footer');
    await expect(footer).toContainText('MIT License');
    await expect(footer).toContainText('ECDICT');
    await expect(footer).toContainText('离线查询');
    // 上游数据来源来自构建产物 manifest.json（固定样例 ECDICT 来源声明）。
    await expect(footer).toContainText('数据来源');
    await expect(footer).toContainText('EDictAZ');
    await expect(footer).toContainText('cdict-1.0-1');
    await expect(footer).toContainText('BNC');
    await expect(footer).not.toHaveText('释义来自本地 ECDICT 词典（MIT License）· 离线查询');
  });

  test('关闭按钮收起浮层并清除选中；Escape 同样关闭清除', async ({ page }) => {
    await openReader(page);
    await clickPanelWord(page, 'identity');
    await expect(page.locator('#query-popover')).toBeVisible();
    await page.locator('#qp-close').click();
    await expect(page.locator('#query-popover')).toBeHidden();
    await expect(page.locator('.q-word.q-selected')).toHaveCount(0);

    // 再次单击同块的另一处词典命中词（b1 中第二个 'identity'）。
    await clickPanelWord(page, 'identity', 1);
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('.q-word.q-selected')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('#query-popover')).toBeHidden();
    await expect(page.locator('.q-word.q-selected')).toHaveCount(0);
    expect(await page.evaluate(() => window.getSelection().isCollapsed)).toBe(true);
  });

  test('未收录词条：自动回退 LLM 句子上下文解释并标注来源', async ({ page }) => {
    await openReader(page);
    const explanationRequests = () => minimax.requests.filter((request) => request.text.startsWith('Word:'));
    const callsBefore = explanationRequests().length;
    await clickPanelWord(page, 'document');
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-source')).toHaveText('AI');
    await expect(page.locator('#qp-note')).toContainText('词典未收录「document」');
    await expect(page.locator('.qp-explanation')).toContainText('【释】');
    await expect(page.locator('.qp-engine-row .translation-engine')).toHaveText('MiniMax-M3.1-Flash');
    expect(explanationRequests()).toHaveLength(callsBefore + 1);
    // LLM 输入带所在句子上下文（块级原文）。
    expect(explanationRequests().at(-1).text).toContain('Word: document');
    expect(explanationRequests().at(-1).text).toContain(
      'The reading position of this document is stored per content identity',
    );
    // 首版不维护查词历史：查询不写入任何本地存储（缓存仅内存会话）。
    const keys = await page.evaluate(() => Object.keys(window.localStorage));
    expect(keys.filter((key) => /dict|lookup|history|word/i.test(key))).toEqual([]);
  });

  test('词典数据未准备：明确报告词典故障并回退 LLM', async ({ page }) => {
    // 独立服务：显式指向空目录（不依赖真实数据是否已构建）；配 mock Docling 与 mock MiniMax。
    const emptyDict = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-empty-'));
    const mock2 = await startMockDocling({});
    const minimax2 = await startMockMinimax({
      translate: (text) => (text.startsWith('Word:') ? '【释】LLM explanation' : `【译】${text}`),
    });
    const service2 = await startService({
      env: {
        READEVA_DOCLING_URL: mock2.base,
        READEVA_ECDICT_DIR: emptyDict,
        READEVA_MINIMAX_BASE_URL: `${minimax2.base}/v1`,
        MINIMAX_API_KEY: 'test-key',
      },
    });
    try {
      const res = await fetch(`${service2.base}/api/documents/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-filename': 'sample-a.pdf' },
        body: fs.readFileSync(FIXTURE_A),
      });
      const docId2 = (await res.json()).document.id;
      await page.goto(`${service2.base}/#/read/${docId2}`);
      await expect(page.locator('#parse-content .parse-block').first()).toBeVisible({ timeout: 15000 });
      await clickPanelWord(page, 'identity');
      await expect(page.locator('#query-popover')).toBeVisible();
      await expect(page.locator('#qp-source')).toHaveText('AI');
      // 词典故障明确报告，同时给出 LLM 解释。
      await expect(page.locator('#qp-note')).toContainText('词典查询失败');
      await expect(page.locator('#qp-note')).toContainText('dictionary data not prepared');
      await expect(page.locator('.qp-explanation')).toContainText('【释】');
      expect(minimax2.requests.filter((request) => request.text.startsWith('Word:'))).toHaveLength(1);
      // 无归因信息（词典故障）：页脚降级为静态文案（hidden 属性不被 CSS 覆盖）。
      await expect(page.locator('#qp-footer')).toBeHidden();
    } finally {
      await stopService(service2);
      await mock2.close();
      await minimax2.close();
    }
  });
});
