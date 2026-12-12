import { expect, test } from '@playwright/test';
import { createReaderHarness } from '../helpers/reader-harness.js';
import { makeParsedPage } from '../helpers/parsed-page-builder.js';

/**
 * Issue #85 浏览器级 E2E：查询浮层的个人词典词汇发现与收录闭环（真实用户操作）。
 *
 * - 点击查词：浮层在主查询结果之外展示个人词典区（模拟来源标注）——LLM 发现表达、
 *   程序查询 mock 词典候选义项、LLM 选择义项、程序校验；用户确认或改选后收录。
 * - 拖选翻译：查询结果下方展示推荐区（单词/短语/习语按发现结果呈现，不凑齐类型）。
 * - 降级隔离：LLM 未配置/故障只在个人词典区反馈，主查询（词典/翻译）不受阻断；
 *   未命中/无法匹配时可保留待匹配候选。
 * - 已收录资产可继续保存本次语境（追加阅读记录）。
 *
 * LLM 用专用 mock（harness.vocabLlm）脚本化两阶段响应；主查询翻译用独立 mock，
 * 请求计数互不污染。自动化使用 mock LLM；真实 LLM 验收另跑真实服务（见报告）。
 */
test.describe.configure({ mode: 'serial' });

const PAGE_1 = makeParsedPage({
  blocks: [
    { type: 'heading', text: 'Cabin operations notes' },
    {
      type: 'paragraph',
      text: 'She turned down the volume because the neighbours were complaining about the noise.',
    },
    { type: 'paragraph', text: 'The crew gave up the search at dusk after the storm.' },
  ],
});

const PAGE_3 = makeParsedPage({
  blocks: [{ type: 'paragraph', text: 'She turned down the job offer without any hesitation at all.' }],
});

test('alternate sense remains collected across cached reopen without linking recommendation to it', async ({
  page,
}) => {
  const isolated = createReaderHarness({ pages: { 1: PAGE_1 }, vocabLlm: {} });
  try {
    await isolated.start();
    isolated.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
      ),
    );
    await isolated.openReader(page);
    await isolated.clickWord(page, 'turned');
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item).toBeVisible();
    await item.locator('.vocab-more').click();
    await item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect').click();
    await expect(
      item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect-status'),
    ).toBeVisible();
    const alt = (await isolated.fetchVocabAssets()).find((asset) => asset.senseId === 'turn-down.2');
    await page.locator('#qp-close').click();
    await isolated.clickWord(page, 'turned');
    await expect(item.locator('.vocab-sense[data-sense-id="turn-down.1"] .vocab-collect')).toHaveText('收录');
    await item.locator('.vocab-more').click();
    const button = item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect');
    await expect(button).toHaveText('保存本次语境');
    await expect
      .poll(async () => {
        const events = (await (await fetch(`${isolated.base}/api/vocabulary/events`)).json()).events;
        return events.filter(
          (event) => event.type === 'recommendation-shown' && event.detail?.expression === 'turn down',
        ).length;
      })
      .toBe(2);
    const events = (await (await fetch(`${isolated.base}/api/vocabulary/events`)).json()).events;
    expect(
      events
        .filter((event) => event.type === 'recommendation-shown')
        .every((event) => event.assetId !== alt.id),
    ).toBe(true);
    await button.click();
    await expect
      .poll(
        async () => (await isolated.fetchVocabAssets()).find((asset) => asset.id === alt.id).readingsCount,
      )
      .toBe(2);
  } finally {
    await isolated.close();
  }
});

/** 两阶段行为脚本：第一步发现表达，第二步选择义项。 */
function vocabSteps(discovery, selection) {
  return [{ text: JSON.stringify(discovery) }, { text: JSON.stringify(selection) }];
}

test.describe('查询浮层：词汇发现与收录', () => {
  let harness;

  test.beforeAll(async () => {
    harness = createReaderHarness({
      pages: { 1: PAGE_1, 3: PAGE_3 },
      vocabLlm: {},
    });
    await harness.start();
  });

  test.afterAll(async () => {
    await harness.close();
  });

  test('点击查词：浮层展示个人词典区（模拟来源标注）→ 确认推荐义项收录 → 服务端落盘', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
      ),
    );
    await harness.openReader(page);
    await harness.clickWord(page, 'turned');

    // 主查询结果与个人词典区并存（主流程不受词汇发现影响）。
    await harness.expectPopoverResult(page);
    await expect(page.locator('#qp-vocab')).toBeVisible();
    await expect(page.locator('.vocab-source-tag')).toBeVisible();
    const sourceTag = await page.locator('.vocab-source-tag').textContent();
    expect(sourceTag).toContain('模拟');
    await expect
      .poll(async () =>
        (await (await fetch(`${harness.base}/api/vocabulary/events`)).json()).events.some(
          (event) => event.type === 'recommendation-shown',
        ),
      )
      .toBe(true);

    // 匹配义项默认展示：简短原释义 + 推荐 + 收录入口。
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item).toBeVisible();
    const senseRow = item.locator('.vocab-sense[data-sense-id="turn-down.1"]');
    await expect(senseRow).toBeVisible();
    await expect(senseRow.locator('.vocab-sense-definition')).toContainText('refuse an offer');
    await expect(senseRow.locator('.vocab-sense-gloss')).toContainText('拒绝');
    await expect(item.locator('.vocab-recommended-chip')).toContainText('推荐');
    await expect(item.locator('.vocab-expression-type')).toContainText('短语动词');

    // 收录（确认推荐义项）。
    await senseRow.locator('.vocab-collect').click();
    await expect(senseRow.locator('.vocab-collect-status')).toContainText('已收录到个人词典');
    // 服务端真源：资产创建，阅读记录携带原句与句中形式。
    const assets = await harness.fetchVocabAssets();
    const asset = assets.find((a) => a.senseId === 'turn-down.1');
    expect(asset).toBeTruthy();
    expect(asset.headword).toBe('turn down');
    await expect
      .poll(async () =>
        (await (await fetch(`${harness.base}/api/vocabulary/assets/${asset.id}`)).json()).events.some(
          (event) => event.type === 'recommendation-shown' && event.assetId === asset.id,
        ),
      )
      .toBe(true);
    // 收录后按钮转为保存本次语境。
    await expect(senseRow.locator('.vocab-collect')).toContainText('保存本次语境');
  });

  test('改选：展开同一词条其他义项 → 收录不同义项为独立资产', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'turned');
    await harness.expectPopoverResult(page);
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item).toBeVisible();

    // 展开「其他义项」后改选 turn-down.2（调低音量/热度）。
    await item.locator('.vocab-more').click();
    const altSense = item.locator('.vocab-sense[data-sense-id="turn-down.2"]');
    await expect(altSense).toBeVisible();
    await expect(altSense.locator('.vocab-sense-gloss')).toContainText('调低');
    await altSense.locator('.vocab-collect').click();
    await expect(altSense.locator('.vocab-collect-status')).toContainText('已收录到个人词典');
    await page.locator('#qp-close').click();
    await harness.clickWord(page, 'turned');
    const reopened = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(reopened.locator('.vocab-sense[data-sense-id="turn-down.1"] .vocab-collect')).toHaveText(
      '保存本次语境',
    );
    await reopened.locator('.vocab-more').click();
    await expect(reopened.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect')).toHaveText(
      '保存本次语境',
    );

    const assets = await harness.fetchVocabAssets();
    expect(assets.find((a) => a.senseId === 'turn-down.2')).toBeTruthy();
    const recommended = assets.find((a) => a.senseId === 'turn-down.1');
    await expect
      .poll(async () => {
        const body = await (await fetch(`${harness.base}/api/vocabulary/events`)).json();
        return body.events.find(
          (event) => event.type === 'recommendation-shown' && event.detail?.expression === 'turn down',
        )?.assetId;
      })
      .toBe(recommended.id);
    const before = assets.find((a) => a.senseId === 'turn-down.2').readingsCount;
    await reopened.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect').click();
    await expect
      .poll(
        async () => (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.2').readingsCount,
      )
      .toBe(before + 1);
    // 改选不覆盖原推荐义项的资产（不同义项分别收录为不同资产）。
    expect(assets.filter((a) => a.headword === 'turn down')).toHaveLength(2);
  });

  test('已收录资产继续保存本次语境：不同句子追加阅读记录', async ({ page }) => {
    await harness.openReader(page, { to: 3 });
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
      ),
    );
    await harness.clickWord(page, 'turned');
    await harness.expectPopoverResult(page);
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item).toBeVisible();
    const senseRow = item.locator('.vocab-sense[data-sense-id="turn-down.1"]');
    await expect(senseRow.locator('.vocab-collect')).toContainText('保存本次语境');
    const before = (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.1');
    await senseRow.locator('.vocab-collect').click();
    await expect(senseRow.locator('.vocab-collect-status')).toContainText('本次语境已保存');
    const after = (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.1');
    expect(after.readingsCount).toBe(before.readingsCount + 1);
  });

  test('同一语境连续主动收录各自保存阅读记录', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'turn-down.1' }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'turned');
    const button = page.locator('.vocab-sense[data-sense-id="turn-down.1"] .vocab-collect');
    await expect(button).toBeVisible();
    const before =
      (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.1')?.readingsCount ?? 0;
    await button.click();
    await expect
      .poll(
        async () =>
          (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.1')?.readingsCount,
      )
      .toBe(before + 1);
    await button.click();
    await expect
      .poll(
        async () => (await harness.fetchVocabAssets()).find((a) => a.senseId === 'turn-down.1').readingsCount,
      )
      .toBe(before + 2);
  });
  test('词典未命中：可保留待匹配候选', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps({ expressions: [{ expression: 'serendipity', form: null }] }, {}),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'neighbours');
    await harness.expectPopoverResult(page);
    const missing = page.locator('.vocab-missing');
    await expect(missing).toBeVisible();
    await expect(missing.locator('.vocab-missing-text')).toContainText('未收录');
    await missing.locator('.vocab-keep').click();
    await expect(missing.locator('.vocab-keep-status')).toContainText('已保留待匹配候选');
    const candidates = await harness.fetchVocabCandidates('pending');
    expect(candidates.some((c) => c.expression === 'serendipity')).toBe(true);
    await expect(missing.locator('.vocab-keep')).toBeDisabled();
  });

  test('无法匹配语境义项：完整义项仍可改选或保留候选', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: null }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'turned');
    await harness.expectPopoverResult(page);
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item.locator('.vocab-nomatch-text')).toContainText('无法确定');
    // 所有义项可见（用户改选）。
    await expect(item.locator('.vocab-sense[data-sense-id="turn-down.1"]')).toBeVisible();
    await expect(item.locator('.vocab-sense[data-sense-id="turn-down.2"]')).toBeVisible();
    await expect(item.locator('.vocab-collect').first()).toBeVisible();
  });

  test('模型虚构义项时显示待匹配，并允许改选已有义项', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'turn down', form: 'turned down' }] },
        { selections: [{ expression: 'turn down', senseId: 'invented' }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'turned');
    await harness.expectPopoverResult(page);
    const item = page.locator('.vocab-item[data-expression="turn down"]');
    await expect(item.locator('.vocab-nomatch-text')).toContainText('无法确定');
    await expect(item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect')).toBeVisible();
    await item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect').click();
    await expect(
      item.locator('.vocab-sense[data-sense-id="turn-down.2"] .vocab-collect-status'),
    ).toBeVisible();
  });

  test('模型结构异常时提示并允许保留候选，主查询仍可用', async ({ page }) => {
    harness.vocabMinimax.setBehavior([{ text: 'not JSON' }]);
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'turned');
    await harness.expectPopoverResult(page);
    await expect(page.locator('#qp-vocab .vocab-error-text')).toContainText('词汇发现失败');
    await expect(page.locator('#qp-vocab .vocab-loading')).toHaveCount(0);
    await expect(page.locator('#qp-vocab .vocab-keep')).toBeEnabled();
    await expect(page.locator('#qp-result')).toBeVisible();
  });
  test('clicked seed remains available when discovery finds another expression', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'cabin crew', form: 'Cabin' }] },
        { selections: [{ expression: 'cabin', senseId: 'cabin.2' }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.clickWord(page, 'Cabin');
    await harness.expectPopoverResult(page);
    const item = page.locator('.vocab-item[data-expression="cabin"]');
    await expect(item.locator('.vocab-sense[data-sense-id="cabin.2"]')).toBeVisible();
    await item.locator('.vocab-more').click();
    await item.locator('.vocab-sense[data-sense-id="cabin.1"] .vocab-collect').click();
    await expect(item.locator('.vocab-sense[data-sense-id="cabin.1"] .vocab-collect-status')).toBeVisible();
    await expect(page.locator('.vocab-item[data-expression="cabin crew"]')).toBeVisible();
  });
  for (const status of [409, 503]) {
    test(`discovery ${status} leaves no loading state`, async ({ page }) => {
      await page.route('**/api/vocabulary/discover', (route) =>
        route.fulfill({ status, json: { error: 'unavailable' } }),
      );
      await harness.openReader(page, { to: 1 });
      await harness.clickWord(page, 'turned');
      await harness.expectPopoverResult(page);
      await expect(page.locator('#qp-vocab .vocab-error-text')).toBeVisible();
      await expect(page.locator('#qp-vocab .vocab-loading')).toHaveCount(0);
      await expect(page.locator('#qp-vocab .vocab-keep')).toBeEnabled();
    });
  }
  test('拖选翻译：查询结果下方推荐区展示发现的短语并可直接收录', async ({ page }) => {
    harness.vocabMinimax.setBehavior(
      vocabSteps(
        { expressions: [{ expression: 'give up', form: 'gave up' }] },
        { selections: [{ expression: 'give up', senseId: 'give-up.1' }] },
      ),
    );
    await harness.openReader(page, { to: 1 });
    await harness.dragWordTo(page, 'gave', 'search');
    await harness.expectPopoverResult(page);
    await expect(page.locator('#qp-result .translation-text')).toContainText('【译】');
    // 推荐区在查询结果下方（推荐单词/短语/习语，按发现结果呈现）。
    const item = page.locator('.vocab-item[data-expression="give up"]');
    await expect(item).toBeVisible();
    const typeText = await item.locator('.vocab-expression-type').textContent();
    expect(['习语', '短语动词', '固定搭配']).toContain(typeText);
    const senseRow = item.locator('.vocab-sense[data-sense-id="give-up.1"]');
    await senseRow.locator('.vocab-collect').click();
    await expect(senseRow.locator('.vocab-collect-status')).toContainText('已收录到个人词典');
    const assets = await harness.fetchVocabAssets();
    const asset = assets.find((a) => a.senseId === 'give-up.1');
    expect(asset).toBeTruthy();
    // 阅读记录原句快照 = 拖选选文。
    const detail = await (await fetch(`${harness.base}/api/vocabulary/assets/${asset.id}`)).json();
    expect(detail.asset.readings.some((r) => r.sentence.includes('gave up the search'))).toBe(true);
  });
});

test.describe('降级隔离：未配置密钥与 LLM 故障', () => {
  test('未配置密钥：个人词典区明确提示，主查词（词典命中）不受影响', async ({ page }) => {
    const harness = createReaderHarness({
      pages: { 1: PAGE_1 },
      env: { MINIMAX_API_KEY: '' },
    });
    await harness.start();
    try {
      await harness.openReader(page);
      await harness.clickWord(page, 'turned');
      // 主查询按既有降级契约呈现错误态（词典未收录 + LLM 未配置），与个人词典区互不干扰。
      await expect(page.locator('#query-popover')).toBeVisible();
      await expect(page.locator('#qp-status')).toContainText('未配置');
      await expect(page.locator('#qp-retry')).toBeVisible();
      const vocab = page.locator('#qp-vocab');
      await expect(vocab).toBeVisible();
      await expect(vocab.locator('.vocab-error-text')).toContainText('未配置');
      // 保留候选仍可用（不需要 LLM）。
      const keepBtn = vocab.locator('.vocab-keep');
      await expect(keepBtn).toBeVisible();
    } finally {
      await harness.close();
    }
  });

  test('降级状态下保留候选失败时可见错误并可重试', async ({ page }) => {
    const harness = createReaderHarness({ pages: { 1: PAGE_1 }, env: { MINIMAX_API_KEY: '' } });
    await harness.start();
    try {
      await harness.openReader(page);
      await harness.clickWord(page, 'turned');
      const vocab = page.locator('#qp-vocab');
      await expect(vocab.locator('.vocab-error-text')).toContainText('未配置');
      await page.route('**/api/vocabulary/candidates', (route) =>
        route.fulfill({ status: 500, json: { error: 'write failed' } }),
      );
      await vocab.locator('.vocab-keep').click();
      await expect(vocab.locator('.vocab-keep-status')).toContainText('保留失败');
      await expect(vocab.locator('.vocab-keep')).toBeEnabled();
      await page.unroute('**/api/vocabulary/candidates');
      await vocab.locator('.vocab-keep').click();
      await expect(vocab.locator('.vocab-keep')).toBeDisabled();
      await expect(vocab.locator('.vocab-keep-status')).toContainText('已保留');
    } finally {
      await harness.close();
    }
  });
  test('LLM 故障：个人词典区错误提示 + 保留候选可用，主翻译不受阻断', async ({ page }) => {
    const harness = createReaderHarness({
      pages: { 1: PAGE_1 },
      vocabLlm: {},
    });
    await harness.start();
    try {
      await harness.openReader(page);
      // 词汇发现 mock 故障。
      harness.vocabMinimax.setBehavior([{ mode: 'failure', message: 'vocab upstream down' }]);
      await harness.clickWord(page, 'turned');
      await harness.expectPopoverResult(page);
      const vocab = page.locator('#qp-vocab');
      await expect(vocab.locator('.vocab-error-text')).toContainText('词汇发现失败');
      await expect(vocab.locator('.vocab-keep')).toBeVisible();
      // 主查询不受影响：翻译 mock 正常服务（拖选主流程可完成）。
      const mainCallsBefore = harness.minimax.chatCalls();
      await page.keyboard.press('Escape');
      await harness.dragWordTo(page, 'gave', 'search');
      await harness.expectPopoverResult(page);
      await expect(page.locator('#qp-result .translation-text')).toContainText('【译】');
      expect(harness.minimax.chatCalls()).toBeGreaterThan(mainCallsBefore);
      // 词汇发现 mock 的故障不污染主 mock（两个上游互相隔离）；查词与拖选各
      // 触发一次独立的词汇发现尝试（各自失败并各自降级）。
      expect(harness.vocabMinimax.chatCalls()).toBe(2);
    } finally {
      await harness.close();
    }
  });
});
