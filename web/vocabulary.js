import {
  fetchVocabularyService,
  fetchVocabularyAssets,
  fetchVocabularyAsset,
  deleteVocabularyAsset,
  fetchVocabularyCandidates,
  deleteVocabularyCandidate,
  requestVocabularyDiscover,
  requestBindCandidate,
} from './api.js';

/**
 * 个人词典页面（Issue #85）：收录的学习资产与待匹配候选的集合视图。
 *
 * - 入口：书库与阅读视图均有入口（个人词典按钮 → #/vocabulary）。
 * - 列表：按最近收录排列；搜索（服务端真源 q）；收录资产 / 待匹配候选筛选。
 * - 资产详情：词典义项与来源（模拟来源标注）、积累的阅读原句与出处；定位仍
 *   有效时可返回原文（定位失效给出明确状态，不误跳）。
 * - 删除收录项：两步确认（不修改来源词典或原文旁的已保存成果）。
 * - 待匹配候选：尝试匹配（两阶段 LLM 发现 + 程序校验）→ 选定义项绑定转正
 *  （保留原阅读语境）；仍无依据时保持候选。
 */

/** 表达类型 → 展示文案。 */
const EXPRESSION_TYPE_LABELS = {
  word: '单词',
  'phrasal-verb': '短语动词',
  collocation: '固定搭配',
  idiom: '习语',
};

/** 定位失效原因 → 展示文案。 */
const LOCATION_REASON_LABELS = {
  'document-missing': '原文档已从书库移除',
  'parse-missing': '原文页解析不可用（未解析或已失效）',
  'parse-replaced': '原文页已重新解析，原定位失效',
  'anchor-missing': '原文中的锚点已不存在',
};

const SEARCH_DEBOUNCE_MS = 300;

function formatDateTime(iso) {
  if (!iso) return '–';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '–' : date.toLocaleString();
}

export class VocabularyPage {
  constructor() {
    this.filter = 'assets';
    this.q = '';
    this.searchTimer = 0;
    this.loadToken = 0;
    this.detailId = null;
    this.el = {
      back: document.querySelector('#vocab-back-button'),
      badge: document.querySelector('#vocab-source-badge'),
      search: document.querySelector('#vocab-search'),
      filterAssets: document.querySelector('#vocab-filter-assets'),
      filterCandidates: document.querySelector('#vocab-filter-candidates'),
      status: document.querySelector('#vocab-status'),
      empty: document.querySelector('#vocab-empty'),
      list: document.querySelector('#vocab-list'),
    };
    this.onSearchInput = this.onSearchInput.bind(this);
    this.onListClick = this.onListClick.bind(this);
  }

  attach() {
    this.el.back?.addEventListener('click', () => {
      window.location.hash = '#/';
    });
    this.el.filterAssets?.addEventListener('click', () => this.setFilter('assets'));
    this.el.filterCandidates?.addEventListener('click', () => this.setFilter('candidates'));
    this.el.search?.addEventListener('input', this.onSearchInput);
    this.el.list?.addEventListener('click', this.onListClick);
  }

  reset() {
    this.filter = 'assets';
    this.q = '';
    this.detailId = null;
    if (this.el.search) this.el.search.value = '';
    this.setFilterButtons();
  }

  setFilter(filter) {
    if (this.filter === filter) return;
    this.filter = filter;
    this.detailId = null;
    this.setFilterButtons();
    this.refresh().catch(() => {});
  }

  setFilterButtons() {
    if (!this.el.filterAssets || !this.el.filterCandidates) return;
    this.el.filterAssets.classList.toggle('active', this.filter === 'assets');
    this.el.filterCandidates.classList.toggle('active', this.filter === 'candidates');
  }

  onSearchInput(event) {
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.q = event.target.value ?? '';
      this.refresh().catch(() => {});
    }, SEARCH_DEBOUNCE_MS);
  }

  showStatus(text, { error = false } = {}) {
    if (!this.el.status) return;
    this.el.status.textContent = text ?? '';
    this.el.status.hidden = !text;
    this.el.status.classList.toggle('is-error', error);
  }

  /** 打开个人词典视图（每次进入重新加载；模拟来源徽章一次性拉取）。 */
  async show() {
    if (!this.badgeLoaded) {
      try {
        const service = await fetchVocabularyService();
        const badge = this.el.badge;
        if (badge && service?.source) {
          badge.textContent = `模拟词典 · ${service.source.displayName}`;
          badge.title = service.source.notice ?? '自编合成模拟数据，非出版社真实内容';
          badge.hidden = false;
        }
      } catch {
        /* 徽章缺失不阻塞页面 */
      }
      this.badgeLoaded = true;
    }
    // 重新进入时刷新列表（收录可能发生在阅读视图）。
    this.detailId = null;
    await this.refresh();
  }

  async refresh() {
    const token = ++this.loadToken;
    this.showStatus('');
    if (this.filter === 'assets') {
      await this.renderAssets(token);
    } else {
      await this.renderCandidates(token);
    }
  }

  async renderAssets(token) {
    let assets = [];
    try {
      const payload = await fetchVocabularyAssets(this.q);
      assets = payload.assets ?? [];
    } catch (err) {
      if (token !== this.loadToken) return;
      this.el.list.replaceChildren();
      this.el.empty.hidden = true;
      this.showStatus(`加载个人词典失败：${err?.message ?? '未知错误'}`, { error: true });
      return;
    }
    if (token !== this.loadToken) return;
    if (this.detailId) {
      await this.renderAssetDetail(this.detailId, token);
      return;
    }
    this.el.empty.hidden = assets.length > 0;
    this.el.empty.textContent = assets.length
      ? ''
      : this.q.trim()
        ? '没有匹配的收录项。'
        : '还没有收录内容。在阅读中点击单词或拖选翻译，确认义项后即可收录到个人词典。';
    this.el.list.replaceChildren();
    for (const asset of assets) {
      this.el.list.append(this.buildAssetCard(asset));
    }
  }

  async renderCandidates(token) {
    let candidates = [];
    try {
      const payload = await fetchVocabularyCandidates('all');
      candidates = payload.candidates ?? [];
    } catch (err) {
      if (token !== this.loadToken) return;
      this.el.list.replaceChildren();
      this.el.empty.hidden = true;
      this.showStatus(`加载待匹配候选失败：${err?.message ?? '未知错误'}`, { error: true });
      return;
    }
    if (token !== this.loadToken) return;
    this.lastCandidates = candidates;
    const needle = this.q.trim().toLowerCase();
    const visible = needle
      ? candidates.filter(
          (c) =>
            String(c.expression ?? '')
              .toLowerCase()
              .includes(needle) ||
            String(c.latestReading?.sentence ?? '')
              .toLowerCase()
              .includes(needle),
        )
      : candidates;
    const pending = visible.filter((c) => c.status === 'pending');
    this.el.empty.hidden = visible.length > 0;
    this.el.empty.textContent = visible.length
      ? ''
      : '没有待匹配候选。阅读中未找到词典依据时，可保留表达与语境，稍后再匹配。';
    this.el.list.replaceChildren();
    for (const candidate of pending) {
      this.el.list.append(this.buildCandidateCard(candidate));
    }
    const bound = visible.filter((c) => c.status === 'bound');
    if (bound.length > 0) {
      const header = document.createElement('h3');
      header.className = 'vocab-group-header';
      header.textContent = '已绑定';
      this.el.list.append(header);
      for (const candidate of bound) {
        this.el.list.append(this.buildCandidateCard(candidate, { bound: true }));
      }
    }
  }

  buildAssetCard(asset) {
    const card = document.createElement('div');
    card.className = 'vocab-asset-card';
    card.dataset.assetId = asset.id;
    const head = document.createElement('div');
    head.className = 'vocab-card-head';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'vocab-open-detail';
    open.textContent = asset.headword ?? '(未命名)';
    open.title = '查看详情';
    head.append(open);
    if (asset.expressionType) {
      const type = document.createElement('span');
      type.className = 'vocab-expression-type';
      type.textContent = EXPRESSION_TYPE_LABELS[asset.expressionType] ?? asset.expressionType;
      head.append(type);
    }
    const source = document.createElement('span');
    source.className = 'vocab-source-tag';
    source.textContent = `模拟词典 · ${asset.sourceName ?? ''}`;
    head.append(source);
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    head.append(spacer);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'vocab-delete';
    del.textContent = '删除';
    del.title = '删除个人收录项（不影响来源词典与原文旁的已保存成果）';
    head.append(del);
    card.append(head);
    const sense = document.createElement('p');
    sense.className = 'vocab-card-sense';
    const gloss = asset.senseSummary?.translation ?? '';
    sense.textContent = [asset.senseSummary?.definition, gloss].filter(Boolean).join(' — ');
    card.append(sense);
    const meta = document.createElement('p');
    meta.className = 'vocab-card-meta';
    meta.textContent = `${asset.readingsCount} 条阅读记录 · 最近收录 ${formatDateTime(asset.lastCapturedAt ?? asset.createdAt)}`;
    card.append(meta);
    return card;
  }

  async renderAssetDetail(id, token) {
    let payload;
    try {
      payload = await fetchVocabularyAsset(id);
    } catch (err) {
      if (token !== this.loadToken) return;
      if (err?.status === 404) {
        // 已被删除：回到列表。
        this.detailId = null;
        await this.renderAssets(token);
        return;
      }
      this.showStatus(`加载详情失败：${err?.message ?? '未知错误'}`, { error: true });
      return;
    }
    if (token !== this.loadToken) return;
    const asset = payload.asset;
    this.el.empty.hidden = true;
    this.el.list.replaceChildren();
    const detail = document.createElement('div');
    detail.className = 'vocab-detail';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'vocab-detail-back';
    back.textContent = '← 返回列表';
    back.addEventListener('click', () => {
      this.detailId = null;
      this.refresh().catch(() => {});
    });
    detail.append(back);
    const head = document.createElement('h2');
    head.className = 'vocab-detail-head';
    head.textContent = asset.headword ?? '';
    detail.append(head);
    const sourceLine = document.createElement('p');
    sourceLine.className = 'vocab-detail-source';
    sourceLine.textContent = `${asset.sourceName ?? ''}（模拟数据${asset.sourceSnapshot ? ` · 快照 ${asset.sourceSnapshot}` : ''}）· 义项 ${asset.senseId}`;
    detail.append(sourceLine);
    const sense = asset.sense ?? {};
    const definition = document.createElement('p');
    definition.className = 'vocab-detail-definition';
    definition.textContent = sense.definition ?? '';
    detail.append(definition);
    const gloss = (sense.translations ?? []).find((t) => typeof t?.text === 'string');
    if (gloss) {
      const glossEl = document.createElement('p');
      glossEl.className = 'vocab-detail-gloss';
      glossEl.textContent = gloss.text;
      detail.append(glossEl);
    }
    for (const example of sense.examples ?? []) {
      if (typeof example?.text !== 'string' || !example.text) continue;
      const exampleEl = document.createElement('p');
      exampleEl.className = 'vocab-detail-example';
      exampleEl.textContent = example.text;
      detail.append(exampleEl);
    }
    if (Array.isArray(sense.labels) && sense.labels.length) {
      const labels = document.createElement('p');
      labels.className = 'vocab-detail-labels';
      labels.textContent = sense.labels.join(' · ');
      detail.append(labels);
    }
    const readingsHeader = document.createElement('h3');
    readingsHeader.textContent = `阅读记录（${asset.readings.length}）`;
    detail.append(readingsHeader);
    for (const reading of asset.readings) {
      detail.append(this.buildReadingRow(reading));
    }
    this.el.list.append(detail);
  }

  buildReadingRow(reading) {
    const row = document.createElement('div');
    row.className = 'vocab-reading';
    row.dataset.locationValid = reading.location?.valid ? 'true' : 'false';
    const sentence = document.createElement('p');
    sentence.className = 'vocab-reading-sentence';
    sentence.textContent = reading.sentence ?? '';
    row.append(sentence);
    if (reading.form) {
      const form = document.createElement('p');
      form.className = 'vocab-reading-form';
      form.textContent = `句中形式：${reading.form}`;
      row.append(form);
    }
    const meta = document.createElement('p');
    meta.className = 'vocab-reading-meta';
    const place = [reading.documentName ?? '（文档已删除）', reading.page ? `第 ${reading.page} 页` : null]
      .filter(Boolean)
      .join(' · ');
    meta.textContent = `${place} · 收录于 ${formatDateTime(reading.capturedAt)}`;
    row.append(meta);
    if (reading.location?.valid) {
      const locate = document.createElement('button');
      locate.type = 'button';
      locate.className = 'vocab-locate';
      locate.textContent = '返回原文';
      locate.title = '打开原文档并定位到收录位置';
      locate.addEventListener('click', () => {
        const unit = reading.anchorUnitId ? `?unit=${encodeURIComponent(reading.anchorUnitId)}` : '';
        window.location.hash = `#/read/${reading.documentId}/${reading.page}${unit}`;
      });
      row.append(locate);
    } else {
      const invalid = document.createElement('span');
      invalid.className = 'vocab-location-invalid';
      invalid.textContent = `定位失效：${LOCATION_REASON_LABELS[reading.location?.reason] ?? '定位不可用'}`;
      row.append(invalid);
    }
    return row;
  }

  buildCandidateCard(candidate, { bound = false } = {}) {
    const card = document.createElement('div');
    card.className = 'vocab-candidate-card';
    card.dataset.candidateId = candidate.id;
    const head = document.createElement('div');
    head.className = 'vocab-card-head';
    const expression = document.createElement('span');
    expression.className = 'vocab-expression';
    expression.textContent = candidate.expression ?? '';
    head.append(expression);
    const status = document.createElement('span');
    status.className = bound ? 'vocab-bound-tag' : 'vocab-candidate-tag';
    status.textContent = bound ? '已绑定' : '待匹配';
    head.append(status);
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    head.append(spacer);
    if (!bound) {
      const match = document.createElement('button');
      match.type = 'button';
      match.className = 'vocab-match-toggle';
      match.textContent = '尝试匹配';
      match.title = '用当前语境重新查找词典义项（LLM 发现 + 程序校验）';
      head.append(match);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'vocab-delete';
    del.textContent = '删除';
    head.append(del);
    card.append(head);
    if (candidate.latestReading) {
      const sentence = document.createElement('p');
      sentence.className = 'vocab-card-sense';
      sentence.textContent = candidate.latestReading.sentence ?? '';
      card.append(sentence);
      const meta = document.createElement('p');
      meta.className = 'vocab-card-meta';
      meta.textContent = `${candidate.latestReading.documentName ?? ''}${
        candidate.latestReading.page ? ` · 第 ${candidate.latestReading.page} 页` : ''
      } · ${candidate.readingsCount} 条语境 · 保留于 ${formatDateTime(candidate.lastCapturedAt ?? candidate.createdAt)}`;
      card.append(meta);
    }
    if (bound && candidate.boundAssetId) {
      const link = document.createElement('p');
      link.className = 'vocab-card-meta';
      link.textContent = `已绑定资产 ${candidate.boundAssetId.slice(0, 12)}…`;
      card.append(link);
    }
    return card;
  }

  /** 候选「尝试匹配」：两阶段发现 → 义项行内呈现 → 绑定收录。 */
  async runCandidateMatch(card, candidate) {
    const panel = card.querySelector('.vocab-match-panel');
    if (panel) {
      panel.hidden = !panel.hidden;
      return;
    }
    const created = document.createElement('div');
    created.className = 'vocab-match-panel';
    const loading = document.createElement('p');
    loading.className = 'vocab-loading';
    loading.textContent = '词典发现中…';
    created.append(loading);
    card.append(created);
    const sentence = candidate.latestReading?.sentence ?? '';
    try {
      const payload = await requestVocabularyDiscover({
        mode: 'lookup',
        seed: candidate.expression,
        context: sentence,
      });
      const items = payload.items ?? [];
      created.replaceChildren();
      if (!sentence.trim()) {
        const noContext = document.createElement('p');
        noContext.textContent = '候选语境为空，无法按语境匹配。';
        created.append(noContext);
        return;
      }
      const matched = items.filter((item) => item.matched);
      if (matched.length === 0) {
        const none = document.createElement('p');
        none.className = 'vocab-missing-text';
        none.textContent = '仍未找到词典依据：候选保持待匹配。';
        created.append(none);
        return;
      }
      for (const item of matched) {
        const itemEl = document.createElement('div');
        itemEl.className = 'vocab-item';
        itemEl.dataset.expression = item.expression ?? '';
        const head = document.createElement('div');
        head.className = 'vocab-item-head';
        const expression = document.createElement('span');
        expression.className = 'vocab-expression';
        expression.textContent = item.expression ?? '';
        head.append(expression);
        itemEl.append(head);
        for (const sense of item.entry?.senses ?? []) {
          const row = document.createElement('div');
          row.className = 'vocab-sense';
          row.dataset.senseId = sense.senseId;
          if (sense.senseId === item.recommendedSenseId) {
            const chip = document.createElement('span');
            chip.className = 'vocab-recommended-chip';
            chip.textContent = '推荐';
            row.append(chip);
          }
          const definition = document.createElement('p');
          definition.className = 'vocab-sense-definition';
          definition.textContent = sense.definition ?? '';
          row.append(definition);
          const gloss = (sense.translations ?? []).find((t) => typeof t?.text === 'string');
          if (gloss) {
            const glossEl = document.createElement('p');
            glossEl.className = 'vocab-sense-gloss';
            glossEl.textContent = gloss.text;
            row.append(glossEl);
          }
          const bind = document.createElement('button');
          bind.type = 'button';
          bind.className = 'vocab-bind';
          bind.dataset.senseId = sense.senseId;
          bind.textContent = '绑定收录';
          bind.addEventListener('click', () => {
            this.bindCandidate(card, candidate, payload, item, sense, created).catch(() => {});
          });
          row.append(bind);
          itemEl.append(row);
        }
        created.append(itemEl);
      }
    } catch (err) {
      created.replaceChildren();
      const error = document.createElement('p');
      error.className = 'vocab-error-text';
      error.textContent =
        err?.status === 503
          ? '词汇服务未配置：请在服务端设置 MINIMAX_API_KEY 后重启服务。'
          : `词汇发现失败：${err?.message ?? '未知错误'}`;
      created.append(error);
    }
  }

  async bindCandidate(card, candidate, payload, item, sense, panel) {
    try {
      await requestBindCandidate(candidate.id, {
        senseRef: { sourceId: payload.source?.id, entryId: item.entry?.entryId, senseId: sense.senseId },
      });
      this.showStatus(`已绑定「${candidate.expression}」→ ${item.expression}（${sense.senseId}）`);
      await this.refresh();
    } catch (err) {
      const error = document.createElement('p');
      error.className = 'vocab-error-text';
      error.textContent = `绑定失败：${err?.message ?? '未知错误'}`;
      panel.append(error);
    }
  }

  /** 两步确认删除（三秒内再次点击确认）。 */
  async handleDelete(button, card) {
    if (button.dataset.confirming !== 'true') {
      button.dataset.confirming = 'true';
      button.textContent = '确认删除';
      setTimeout(() => {
        if (button.isConnected) {
          button.dataset.confirming = 'false';
          button.textContent = '删除';
        }
      }, 3000);
      return;
    }
    button.disabled = true;
    const isAsset = card.classList.contains('vocab-asset-card');
    const id = card.dataset.assetId ?? card.dataset.candidateId;
    try {
      if (isAsset) await deleteVocabularyAsset(id);
      else await deleteVocabularyCandidate(id);
      this.showStatus(isAsset ? '已删除收录项。' : '已删除候选。');
      if (this.detailId === id) this.detailId = null;
      await this.refresh();
    } catch (err) {
      button.disabled = false;
      this.showStatus(`删除失败：${err?.message ?? '未知错误'}`, { error: true });
    }
  }

  onListClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const card = target.closest('.vocab-asset-card, .vocab-candidate-card');
    if (!card) return;
    if (target.closest('.vocab-delete')) {
      this.handleDelete(target.closest('.vocab-delete'), card).catch(() => {});
      return;
    }
    if (target.closest('.vocab-match-toggle')) {
      const id = card.dataset.candidateId;
      const candidate = this.lastCandidates?.find((c) => c.id === id);
      if (candidate) this.runCandidateMatch(card, candidate).catch(() => {});
      return;
    }
    if (target.closest('.vocab-open-detail')) {
      this.detailId = card.dataset.assetId;
      this.refresh().catch(() => {});
    }
  }
}
