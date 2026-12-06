import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReaderHarness } from '../helpers/reader-harness.js';
import { makeParsedPage } from '../helpers/parsed-page-builder.js';

/**
 * Issue #70 阅读器测试底座契约验证（工具公开边界）。
 *
 * 覆盖三类契约（构造器契约与等待/计数契约随后续切片补充）：
 * - Harness 生命周期：启动即就绪（导入 + 预解析 + 词典）、关闭释放全部资源；
 * - 关闭幂等：重复 close 不抛错；
 * - 部分启动失败清理：词典构建失败 / 导入非法 PDF 时，close 清理已成功创建的资源。
 *
 * 资源释放以公开可观察效果为准：HTTP 端点不可达（fetch 拒绝）与临时目录移除，
 * 不探查 Harness 内部状态。
 */

test.describe.configure({ mode: 'serial' });

/** 断言 HTTP 端点已不可达（服务/mock 关闭后的公开可观察效果）。 */
async function expectUnreachable(url) {
  let error = null;
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
  } catch (err) {
    error = err;
  }
  expect(error, `预期 ${url} 已不可达（资源已释放）`).not.toBeNull();
}

test('Harness 生命周期：启动即就绪（导入+预解析完成+词典可用），关闭后释放全部资源', async () => {
  const harness = createReaderHarness({ dictionary: true });
  await harness.start();
  try {
    // 原始句柄可用（Story 11 escape hatch）。
    expect(harness.service?.base).toContain('http://127.0.0.1');
    expect(harness.docId).toBeTruthy();
    expect(harness.docling, '解析 mock 句柄可用').toBeTruthy();
    expect(harness.minimax, '翻译 mock 句柄可用').toBeTruthy();
    expect(fs.existsSync(harness.dictDir), '测试词典目录已创建').toBe(true);

    // 服务健康与词典链路（Harness 注入 READEVA_ECDICT_DIR）。
    const health = await (await fetch(`${harness.base}/api/health`)).json();
    expect(health.ok).toBe(true);
    const lookup = await (await fetch(`${harness.base}/api/dictionary/lookup?word=cabin`)).json();
    expect(lookup.entry?.word).toBe('cabin');

    // 预解析就绪：全部页状态 succeeded（服务端真值，CODING_STANDARDS §8）。
    const meta = await (await fetch(`${harness.base}/api/documents/${harness.docId}`)).json();
    const pageCount = meta.document.pageCount;
    expect(pageCount).toBeGreaterThanOrEqual(1);
    for (let page = 1; page <= pageCount; page += 1) {
      const record = await (
        await fetch(`${harness.base}/api/documents/${harness.docId}/pages/${page}/parse`)
      ).json();
      expect(record.status, `第 ${page} 页预解析完成`).toBe('succeeded');
    }
  } finally {
    await harness.close();
  }

  await expectUnreachable(harness.base);
  await expectUnreachable(harness.docling.base);
  await expectUnreachable(`${harness.minimax.base}/v1/chat/completions`);
  expect(fs.existsSync(harness.dictDir), '词典临时目录已移除').toBe(false);
});

test('Harness 关闭幂等：重复 close 不抛错', async () => {
  const harness = createReaderHarness({ dictionary: false });
  await harness.start();
  await harness.close();
  await expect(harness.close()).resolves.toBeUndefined();
  await expectUnreachable(harness.base);
});

test('Harness 部分启动失败（词典构建失败）：close 清理已创建资源且不抛错', async () => {
  const harness = createReaderHarness({
    dictionary: true,
    dictionaryCsv: path.join(os.tmpdir(), 'readeva-harness-missing-dict.csv'),
  });
  await expect(harness.start()).rejects.toThrow();
  await expect(harness.close()).resolves.toBeUndefined();
  expect(fs.existsSync(harness.dictDir), '词典临时目录已移除').toBe(false);
  expect(harness.minimax, '词典失败先于翻译 mock 创建，句柄保持空').toBeNull();
  expect(harness.docling, '词典失败先于解析 mock 创建，句柄保持空').toBeNull();
  expect(harness.service, '词典失败先于服务创建，句柄保持空').toBeNull();
});

test('Harness 部分启动失败（导入非法 PDF）：close 清理服务与 mock、词典目录移除', async () => {
  // 工具边界注入：非 PDF 字节（导入端点 400 → start 失败），此前词典与 mocks 已创建。
  const junkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readeva-harness-junk-'));
  const junkPath = path.join(junkDir, 'not-a-pdf.pdf');
  fs.writeFileSync(junkPath, 'definitely not a pdf');
  const harness = createReaderHarness({ dictionary: true, pdfPath: junkPath });
  try {
    await expect(harness.start()).rejects.toThrow();
    await expect(harness.close()).resolves.toBeUndefined();
    await expectUnreachable(harness.base);
    await expectUnreachable(harness.docling.base);
    await expectUnreachable(`${harness.minimax.base}/v1/chat/completions`);
    expect(fs.existsSync(harness.dictDir), '词典临时目录已移除').toBe(false);
  } finally {
    fs.rmSync(junkDir, { recursive: true, force: true });
  }
});

test('构造器输出：既有解析 mock 线协议可直接消费的 DoclingDocument', () => {
  const doc = makeParsedPage({
    blocks: [
      { type: 'heading', text: 'Alpha 标题' },
      { type: 'paragraph', text: 'Alpha beta gamma' },
    ],
    regions: [
      { label: 'title', blocks: [0] },
      { label: 'text', blocks: [1] },
    ],
  });
  // 输出边界：DoclingDocument 形态 + readeva_layout 扩展（声明顺序即编号与阅读顺序）。
  expect(doc.schema_name).toBe('DoclingDocument');
  expect(doc.body.children).toHaveLength(2);
  expect(doc.texts.map((t) => t.label)).toEqual(['title', 'paragraph']);
  expect(doc.texts.map((t) => t.text)).toEqual(['Alpha 标题', 'Alpha beta gamma']);
  expect(doc.readeva_layout.regions.map((r) => r.clusterId)).toEqual([0, 1]);
  expect(doc.readeva_layout.itemClusters.map((c) => c.ref)).toEqual(['#/texts/0', '#/texts/1']);

  // 省略 regions 声明 → 无 readeva_layout（旧版块列表回退形态）。
  const legacy = makeParsedPage({ blocks: [{ type: 'paragraph', text: 'Legacy page' }] });
  expect(legacy.readeva_layout).toBeUndefined();
  expect(legacy.body.children).toHaveLength(1);
});

test('构造器契约：声明块按阅读顺序渲染，区域归属由声明直接表达', async ({ page }) => {
  const harness = createReaderHarness({
    dictionary: false,
    preparse: [1],
    pages: {
      1: makeParsedPage({
        blocks: [
          { type: 'heading', text: 'Alpha 标题' },
          { type: 'paragraph', text: 'Alpha beta gamma' },
          { type: 'paragraph', text: 'Delta epsilon zeta' },
        ],
        regions: [
          { label: 'title', blocks: [0] },
          { label: 'text', blocks: [1, 2] },
        ],
      }),
    },
  });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });

    // 区域节点：声明顺序 → r0 标题、r1 文本（编号与阅读顺序由声明直接表达）。
    // 类别断言用 data-region-label 语义属性（登记的稳定定位契约，显示文本经本地化映射）。
    const regions = page.locator('#parse-content .parse-region');
    await expect(regions).toHaveCount(2);
    await expect(regions.nth(0)).toHaveAttribute('data-region-label', 'title');
    await expect(regions.nth(1)).toHaveAttribute('data-region-label', 'text');

    // 文字单元：块顺序 = 单元顺序（阅读顺序），归属由声明映射（r0→t0；r1→t1,t2）。
    const units = page.locator('#parse-content .parse-text-unit');
    await expect(units).toHaveCount(3);
    const unitState = await page.evaluate(() =>
      [...document.querySelectorAll('#parse-content .parse-text-unit')].map((el) => ({
        id: el.dataset.textUnitId,
        regionId: el.dataset.regionId,
        text: el.querySelector('.unit-text')?.textContent ?? '',
      })),
    );
    expect(unitState).toEqual([
      { id: 't0', regionId: 'r0', text: 'Alpha 标题' },
      { id: 't1', regionId: 'r1', text: 'Alpha beta gamma' },
      { id: 't2', regionId: 'r1', text: 'Delta epsilon zeta' },
    ]);
  } finally {
    await harness.close();
  }
});

test('构造器契约：默认坐标确定性补齐（覆盖框与 data-bbox 就绪）', async ({ page }) => {
  const harness = createReaderHarness({
    dictionary: false,
    preparse: [1],
    pages: {
      1: makeParsedPage({
        blocks: [
          { type: 'heading', text: 'Beta 标题' },
          { type: 'paragraph', text: 'Beta one two three' },
          { type: 'paragraph', text: 'Beta four five six' },
        ],
        regions: [
          { label: 'title', blocks: [0] },
          { label: 'text', blocks: [1, 2] },
        ],
      }),
    },
  });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });

    // 全部单元获得有效默认坐标：data-has-position=true + 可解析 data-bbox。
    const bboxes = await page.evaluate(() =>
      [...document.querySelectorAll('#parse-content .parse-text-unit')].map((el) => ({
        has: el.dataset.hasPosition,
        bbox: JSON.parse(el.dataset.bbox ?? 'null'),
      })),
    );
    expect(bboxes).toHaveLength(3);
    for (const item of bboxes) {
      expect(item.has).toBe('true');
      expect(item.bbox).toMatchObject({ coordOrigin: 'TOPLEFT' });
      expect(item.bbox.b).toBeGreaterThan(item.bbox.t); // 逐块堆叠，自上而下。
    }
    expect(bboxes[1].bbox.t).toBeLessThanOrEqual(bboxes[2].bbox.t); // 阅读顺序堆叠。

    // 原页覆盖层就绪：区域框与文字框数量与声明一致。
    await expect(page.locator('#page-overlay .page-region-box')).toHaveCount(2);
    await expect(page.locator('#page-overlay .page-text-box')).toHaveCount(3);
  } finally {
    await harness.close();
  }
});

/** 切片 3：交互 + 等待/计数契约共用页（r1 两单元，跨单元拖选用）。 */
const INTERACTION_PAGE = () =>
  makeParsedPage({
    blocks: [
      { type: 'heading', text: 'Interaction contract page' },
      { type: 'paragraph', text: 'The alpha layout spans units' },
      { type: 'paragraph', text: 'regions preserve words here' },
    ],
    regions: [
      { label: 'title', blocks: [0] },
      { label: 'text', blocks: [1, 2] },
    ],
  });

test('等待契约：译文卡应用完成状态 done 后正文就位', async ({ page }) => {
  const harness = createReaderHarness({ dictionary: false, preparse: [1], pages: { 1: INTERACTION_PAGE() } });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });

    // 区域翻译入口 → 卡片壳层先现（loading）→ 应用完成状态 done（原子替换即正文就位）。
    await page.locator('.parse-region[data-region-id="r1"] [data-translate-region-button]').click();
    const card = page.locator('.block-translation[data-source-kind="region"]');
    await harness.expectCardDone(card);
    await expect(card.locator('.translation-text')).toBeVisible();
    const text = await card.locator('.translation-text').textContent();
    expect(text.trim().length, 'done 卡正文非空（不依赖 mock 文本前缀）').toBeGreaterThan(0);
  } finally {
    await harness.close();
  }
});

test('等待契约：拖选释放后浮层结果就绪，正文非空；结果完成后请求计数恰 +1', async ({ page }) => {
  const harness = createReaderHarness({ dictionary: false, preparse: [1], pages: { 1: INTERACTION_PAGE() } });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });
    const callsBefore = harness.minimax.chatCalls();

    await harness.dragWordTo(page, 'layout', 'regions');
    await harness.expectPopoverResult(page);
    const text = await page.locator('#qp-result .translation-text').textContent();
    expect(text.trim().length, '结果就绪后正文非空（不依赖 mock 文本前缀）').toBeGreaterThan(0);

    // 结果完成后验证请求计数（Story 14）：恰 +1。
    await harness.expectRequestCount(() => harness.minimax.chatCalls(), { from: callsBefore, delta: 1 });
    // 静默窗口内计数保持预期 → 通过（Story 15 正向）。
    await harness.expectNoFurtherRequests(() => harness.minimax.chatCalls(), {
      from: callsBefore + 1,
      windowMs: 400,
    });
  } finally {
    await harness.close();
  }
});

test('计数契约：静默窗口内出现追加调用即失败（具名窗口结论）', async ({ page }) => {
  const harness = createReaderHarness({ dictionary: false, preparse: [1], pages: { 1: INTERACTION_PAGE() } });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });
    const callsBefore = harness.minimax.chatCalls();

    // 工具边界注入：慢响应在途（计数在请求到达 mock 时即 +1）。
    harness.minimax.setDelay(300);
    await harness.clickWord(page, 'alpha');
    await expect(
      harness.expectNoFurtherRequests(() => harness.minimax.chatCalls(), {
        from: callsBefore,
        windowMs: 900,
      }),
    ).rejects.toThrow(/追加/);

    // 收尾：恢复 mock 并等待结果就绪，避免污染后续用例。
    harness.minimax.setDelay(0);
    await harness.expectPopoverResult(page);
  } finally {
    await harness.close();
  }
});

test('构造器契约：显式无坐标内容照常展示且无覆盖框', async ({ page }) => {
  const harness = createReaderHarness({
    dictionary: false,
    preparse: [1],
    pages: {
      1: makeParsedPage({
        blocks: [
          { type: 'heading', text: 'Gamma 标题' },
          { type: 'paragraph', text: 'No provenance paragraph', position: null },
        ],
        regions: [
          { label: 'title', blocks: [0] },
          { label: 'text', blocks: [1] },
        ],
      }),
    },
  });
  await harness.start();
  try {
    await harness.openReader(page, { ready: '.parse-region[data-region-id="r1"]' });

    // 无坐标内容照常展示（Story 4）：单元可见、文字可读，但 has-position=false 且无覆盖框。
    const noProvUnit = page.locator('.parse-text-unit[data-text-unit-id="t1"]');
    await expect(noProvUnit).toBeVisible();
    await expect(noProvUnit).toHaveAttribute('data-has-position', 'false');
    await expect(noProvUnit.locator('.unit-text')).toHaveText('No provenance paragraph');
    await expect(noProvUnit).not.toHaveAttribute('data-bbox');

    // 原页覆盖层只有有位置内容：文字框 1（标题）、无坐标单元不生成覆盖框。
    await expect(page.locator('#page-overlay .page-text-box')).toHaveCount(1);
  } finally {
    await harness.close();
  }
});
