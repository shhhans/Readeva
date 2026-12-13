import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { startService, stopService } from './service.js';
import { startMockDocling } from './mock-docling.js';
import { startMockMinimax } from './mock-minimax.js';
import { buildDictionary } from '../../scripts/build-dictionary.mjs';

/**
 * 共享阅读器 E2E Harness（Issue #70）。
 *
 * 组合既有工具（tests/helpers/service.js、mock-docling.js、mock-minimax.js、
 * scripts/build-dictionary.mjs），封装服务与 mock 启停、文档导入、整本预解析
 * 与资源清理，替代各 spec 复制的 beforeAll/afterAll 样板。
 *
 * 用法（在 Playwright 钩子内）：
 *   const harness = createReaderHarness({ pages: { 1: makeParsedPage({...}) } });
 *   await harness.start();
 *   // ... 测试用例经 harness.openReader / clickWord / dragWordTo 等交互 ...
 *   await harness.close();          // afterAll；幂等，可安全重复调用
 *
 * 隔离与清理契约：
 * - 沿用既有隔离方式：独立服务进程 + os.tmpdir() 随机数据目录 + port 0；
 * - close() 幂等；部分启动失败后调用 close() 只清理已成功创建的资源；
 * - 关闭后句柄保留（可核对 base URL / dictDir 路径等公开可观察效果），但不再可用。
 *
 * Escape hatch（Story 11）：harness 暴露原始句柄（service / docling / minimax /
 * docId / dictDir / base），测试可随时直接使用 Playwright 能力与 mock 行为注入。
 */

const DEFAULT_PDF = 'tests/fixtures/sample-a.pdf';
const DEFAULT_DICT_CSV = 'tests/fixtures/dict/ecdict-fixture.csv';
const TEST_MINIMAX_KEY = 'test-reader-harness';
const PREPARSE_TIMEOUT_MS = 20_000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 创建 Harness（不启动）。返回对象方法：
 * - start()：词典（可选）→ 翻译 mock → 解析 mock → 服务 → 导入 → 预解析；
 * - close()：幂等清理（服务树杀 → mock 关闭 → 词典临时目录移除）。
 *
 * @param {object} [options]
 * @param {Record<string, string|object>} [options.pages] mock-docling byPage：
 *     页码 → DoclingDocument（通常为 parsed-page-builder 产物或 fixture 路径）。
 * @param {'all'|number[]|null} [options.preparse='all'] 导入后预解析的页；
 *     'all' 按文档页数逐页解析（阅读期无后台补全干扰），页码数组或 null 跳过。
 * @param {boolean} [options.dictionary=true] 构建 fixture ECDICT 词典并注入
 *     READEVA_ECDICT_DIR；false 跳过（不配置词典端点）。
 * @param {string} [options.dictionaryCsv] 覆盖词典 fixture CSV 路径（工具边界注入用）。
 * @param {object} [options.minimax] 透传 startMockMinimax 选项（如 translate）。
 * @param {object|null} [options.vocabLlm] 个人词典词汇发现专用 mock（Issue #85）：
 *     提供时创建独立 mock 实例并以 READEVA_VOCABULARY_LLM_BASE_URL 指向它，
 *     与翻译调用隔离（词汇发现的请求计数/行为脚本独立）；不提供时词汇发现
 *     与翻译共用同一上游（生产默认）。
 * @param {object} [options.env] 追加服务进程环境变量（并发/宽限期等调度配置透传）。
 * @param {string} [options.pdfPath] 导入的 PDF 文件路径（默认 tests/fixtures/sample-a.pdf）。
 * @param {string} [options.filename] 导入时的 x-filename 文件名。
 */
export function createReaderHarness({
  pages = {},
  preparse = 'all',
  dictionary = true,
  dictionaryCsv = DEFAULT_DICT_CSV,
  minimax: minimaxOptions = {},
  vocabLlm: vocabLlmOptions = {},
  env: extraEnv = {},
  pdfPath = DEFAULT_PDF,
  filename = 'sample-a.pdf',
} = {}) {
  const harness = {
    /** 原始句柄（escape hatch）：未创建前为 null，close 后保留引用但不再可用。 */
    service: null,
    docling: null,
    minimax: null,
    vocabMinimax: null,
    docId: null,
    dictDir: null,
    base: null,
    closed: false,
  };

  harness.start = async () => {
    if (harness.closed) throw new Error('reader harness: close 后不可再次 start');
    if (harness.service || harness.docId) {
      throw new Error('reader harness: start 只能调用一次');
    }

    // 1. 测试词典（fixture CSV → 临时目录；失败即 start 失败，close 只清理此目录）。
    if (dictionary) {
      harness.dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-dict-harness-'));
      await buildDictionary({ csvPath: dictionaryCsv, outDir: harness.dictDir, minEntries: 1 });
    }

    // 2-3. 翻译与解析 mock（与测试同进程，行为注入/计数经句柄直通）。
    harness.minimax = await startMockMinimax(minimaxOptions);
    if (vocabLlmOptions !== null && vocabLlmOptions !== undefined) {
      // Issue #85：词汇发现专用 mock（与翻译调用隔离）。
      harness.vocabMinimax = await startMockMinimax(vocabLlmOptions);
    }
    harness.docling = await startMockDocling({ byPage: pages });

    // 4. 独立服务进程（与生产 npm start 相同入口；env 与既有 spec 样板一致）。
    harness.service = await startService({
      env: {
        READEVA_DOCLING_URL: harness.docling.base,
        READEVA_MINIMAX_BASE_URL: `${harness.minimax.base}/v1`,
        MINIMAX_API_KEY: TEST_MINIMAX_KEY,
        ...(harness.vocabMinimax
          ? { READEVA_VOCABULARY_LLM_BASE_URL: `${harness.vocabMinimax.base}/v1` }
          : {}),
        ...(harness.dictDir ? { READEVA_ECDICT_DIR: harness.dictDir } : {}),
        ...extraEnv,
      },
    });
    harness.base = harness.service.base;

    // 5. 导入 PDF（内容身份幂等；非 2xx 即 start 失败）。
    const importRes = await fetch(`${harness.base}/api/documents/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': filename },
      body: fs.readFileSync(pdfPath),
    });
    if (!importRes.ok) {
      const body = await importRes.text().catch(() => '');
      throw new Error(`reader harness: 导入 PDF 失败（HTTP ${importRes.status}）${body.slice(0, 300)}`);
    }
    harness.docId = (await importRes.json()).document.id;

    // 6. 预解析（'all' = 按文档页数；以服务端状态真值为完成信号，§8）。
    let targetPages = [];
    if (preparse === 'all') {
      const meta = await (await fetch(`${harness.base}/api/documents/${harness.docId}`)).json();
      targetPages = Array.from({ length: meta.document.pageCount }, (_, i) => i + 1);
    } else if (Array.isArray(preparse)) {
      targetPages = preparse;
    }
    for (const page of targetPages) {
      await fetch(`${harness.base}/api/documents/${harness.docId}/pages/${page}/parse`, {
        method: 'POST',
      });
      const deadline = Date.now() + PREPARSE_TIMEOUT_MS;
      for (;;) {
        const record = await (
          await fetch(`${harness.base}/api/documents/${harness.docId}/pages/${page}/parse`)
        ).json();
        if (record.status === 'succeeded') break;
        if (record.status === 'failed') {
          throw new Error(`reader harness: 第 ${page} 页预解析失败：${record.error ?? '未知原因'}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`reader harness: 第 ${page} 页预解析超时（状态 ${record.status}）`);
        }
        await delay(250);
      }
    }
  };

  harness.close = async () => {
    if (harness.closed) return;
    harness.closed = true;
    // 逐项判空：部分启动失败时只清理已成功创建的资源。
    if (harness.service) await stopService(harness.service);
    if (harness.docling) await harness.docling.close();
    if (harness.minimax) await harness.minimax.close();
    if (harness.vocabMinimax) await harness.vocabMinimax.close();
    if (harness.dictDir) fs.rmSync(harness.dictDir, { recursive: true, force: true });
  };

  /** 打开阅读视图并等待页面与解析就绪；ready 缺省等待任一内容节点可见。 */
  harness.openReader = async (
    page,
    { to = 1, ready = '#parse-content .parse-region, #parse-content .parse-block' } = {},
  ) => {
    await page.goto(`${harness.base}/#/read/${harness.docId}`);
    await expect(page.locator('#viewer')).toHaveAttribute('data-page', /\d+/);
    await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
      timeout: 15000,
    });
    // 阅读位置服务端持久：重开可能恢复到上次页码，统一归位目标页。
    const restored = await page.locator('#viewer').getAttribute('data-page');
    if (restored !== String(to)) await harness.gotoPage(page, to);
    await expect(page.locator(ready).first()).toBeVisible();
  };

  /** 翻页：真实输入事件（页码输入框，aria-label「页码」）+ 页码与解析就绪等待。 */
  harness.gotoPage = async (page, number) => {
    await page.getByLabel('页码').fill(String(number));
    await page.getByLabel('页码').press('Enter');
    await expect(page.locator('#viewer')).toHaveAttribute('data-page', String(number));
    await expect(page.locator('#parse-state .parse-entry[data-page-status="succeeded"]')).toBeVisible({
      timeout: 15000,
    });
  };

  // ---- 核心真实交互（真实鼠标输入事件；.q-word 为登记的稳定定位契约）----

  const wordRect = async (page, text, occurrence = 0) => {
    return page.evaluate(
      ({ text, occurrence }) => {
        const words = [...document.querySelectorAll('#parse-content .q-word')].filter(
          (el) => el.textContent === text,
        );
        const el = words[occurrence];
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      },
      { text, occurrence },
    );
  };

  /** 目标词（第 occurrence 个同名词）的视口矩形与中心点（悬浮/坐标断言用）。 */
  harness.wordRect = wordRect;

  /** 单击整词（真实鼠标点击词中心；触发查词/译文浮层）。 */
  harness.clickWord = async (page, text, occurrence = 0) => {
    const rect = await wordRect(page, text, occurrence);
    expect(rect, `面板中找不到目标词: ${text}`).not.toBeNull();
    await page.mouse.click(rect.x, rect.y);
  };

  /** 跨词拖选（真实 mouse down/move/up，多步移动；释放触发整体翻译）。 */
  harness.dragWordTo = async (page, fromText, toText, { fromOccurrence = 0, toOccurrence = 0 } = {}) => {
    const from = await wordRect(page, fromText, fromOccurrence);
    const to = await wordRect(page, toText, toOccurrence);
    expect(from, `面板中找不到起点词: ${fromText}`).not.toBeNull();
    expect(to, `面板中找不到终点词: ${toText}`).not.toBeNull();
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
  };

  /** 显式保存浮层当前结果（保存释义/保存译文按钮随结果类型变化）。 */
  harness.saveFromPopover = async (page) => {
    await page.getByRole('button', { name: /保存(释义|译文)/ }).click();
    await expect(page.locator('#qp-save-status')).toBeVisible();
  };

  /** 删除指定保存产物块（角色定位；后续断言留在用例内）。 */
  harness.deleteNote = async (page, noteId) => {
    await page.locator(`.word-note[data-note-id="${noteId}"]`).getByRole('button', { name: '删除' }).click();
  };

  /** 目标词所在来源单元（文字单元或旧版块）的 id。 */
  harness.anchorIdOf = async (page, word, occurrence = 0) => {
    return page.evaluate(
      ({ word, occurrence }) => {
        const words = [...document.querySelectorAll('#parse-content .q-word')].filter(
          (el) => el.textContent === word,
        );
        const unit = words[occurrence]?.closest('.parse-text-unit, .parse-block');
        return unit?.dataset.textUnitId ?? unit?.dataset.blockId ?? null;
      },
      { word, occurrence },
    );
  };

  /** 紧跟锚点单元之后的保存产物块 id 序列（插入位置证据）。 */
  harness.notesAfterAnchor = async (page, anchorId) => {
    return page.evaluate((anchor) => {
      const anchorEl = document.querySelector(
        `.parse-text-unit[data-text-unit-id="${anchor}"], .parse-block[data-block-id="${anchor}"]`,
      );
      if (!anchorEl) return null;
      const ids = [];
      let sibling = anchorEl.nextElementSibling;
      while (sibling?.classList.contains('word-note')) {
        ids.push(sibling.dataset.noteId);
        sibling = sibling.nextElementSibling;
      }
      return ids;
    }, anchorId);
  };

  /** 服务端真值：当前页保存产物集合（GET word-notes，§8）。 */
  harness.fetchWordNotes = async (pageNo = 1) => {
    const res = await fetch(`${harness.base}/api/documents/${harness.docId}/pages/${pageNo}/word-notes`);
    return (await res.json()).notes;
  };

  /** 服务端真值：个人词典资产列表（Issue #85）。 */
  harness.fetchVocabAssets = async () => {
    const res = await fetch(`${harness.base}/api/vocabulary/assets`);
    return (await res.json()).assets;
  };

  /** 服务端真值：个人词典候选列表（Issue #85，status 默认 all）。 */
  harness.fetchVocabCandidates = async (status = 'all') => {
    const res = await fetch(`${harness.base}/api/vocabulary/candidates?status=${status}`);
    return (await res.json()).candidates;
  };

  // ---- 显式等待与计数观察契约（Story 13-15；交互原语不隐式等待全页异步任务）----

  /** 浮层结果就绪：浮层可见且结果区已渲染（失败态由用例自行断言状态文本）。 */
  harness.expectPopoverResult = async (page) => {
    await expect(page.locator('#query-popover')).toBeVisible();
    await expect(page.locator('#qp-result')).toBeVisible();
  };

  /** 译文卡应用完成状态：data-translation-state=done（原子替换即正文就位）。 */
  harness.expectCardDone = async (card) => {
    await expect(card).toHaveAttribute('data-translation-state', 'done');
    return card;
  };

  /** 结果完成后验证请求计数恰为 from + delta（轮询至达标或超时）。 */
  harness.expectRequestCount = async (
    getCount,
    { from, delta = 1, timeoutMs = 10_000, label = '请求计数' } = {},
  ) => {
    if (!Number.isInteger(from)) throw new TypeError('expectRequestCount: from 必须是整数');
    const target = from + delta;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const current = getCount();
      if (current === target) return current;
      if (Date.now() > deadline) {
        throw new Error(`${label}: 等待计数 ${target}（from ${from} + delta ${delta}）超时，当前 ${current}`);
      }
      await delay(100);
    }
  };

  /**
   * 具名静默窗口：在 windowMs（默认 1500ms）内持续检查计数保持 from，
   * 窗口内出现追加调用即失败；结论仅限该窗口，不宣称未来永远没有追加请求。
   * 前置：调用前应先完成结果等待并核对计数（进入时计数不符立即失败）。
   */
  harness.expectNoFurtherRequests = async (getCount, { from, windowMs = 1500, label = '静默窗口' } = {}) => {
    if (!Number.isInteger(from)) throw new TypeError('expectNoFurtherRequests: from 必须是整数');
    const deadline = Date.now() + windowMs;
    let observed = getCount();
    if (observed !== from) {
      throw new Error(`${label}: 进入窗口时计数 ${observed} ≠ 预期 ${from}（先完成结果等待并核对计数）`);
    }
    while (Date.now() < deadline) {
      await delay(Math.min(100, deadline - Date.now()));
      observed = getCount();
      if (observed !== from) {
        throw new Error(
          `${label}: 窗口内观测到追加请求（${from} → ${observed}）；结论仅限本窗口（${windowMs}ms）`,
        );
      }
    }
    return from;
  };

  return harness;
}
