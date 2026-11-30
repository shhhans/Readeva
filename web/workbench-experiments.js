/**
 * 实验快照面板（Issue #31，父规格 #29 用户故事 29–40）。
 *
 * - 已保存实验标签列表：标签/页码/保存时间/耗时；点击恢复该实验（回调宿主）；
 *   当前打开项高亮；
 * - 参数差异比较：任选两个已保存实验，逐字段对比生效配置（仅列差异项），
 *   同时展示两侧标签/页码/结果对应信息（标签、页面和结果保持正确对应）。
 *
 * 面板只负责列表与比较渲染；保存入口在运行卡（未保存结果 → 手动保存），
 * 恢复（参数/结果/原页）由宿主（workbench.js）实现。
 */

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso ?? '';
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatValue(value) {
  if (value === undefined || value === null) return '（未设置）';
  if (Array.isArray(value)) return value.length ? JSON.stringify(value) : '（空）';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export class WorkbenchExperimentPanel {
  constructor({ mount, onOpen } = {}) {
    this.mount = mount;
    this.onOpen = onOpen ?? (() => {});
    this.experiments = []; // 轻量列表（含生效配置）
    this.activeId = null; // 当前打开的 experimentId

    this.mount.innerHTML = `
      <h3 class="wb-section-title">已保存实验 <span id="wb-exp-count" class="muted"></span></h3>
      <p class="muted wb-exp-hint">点击标签恢复参数、结果与原页；已保存快照固定不可变——修改参数重新运行会产生新的未保存实验，保存时新增标签。</p>
      <ul id="wb-exp-list" class="wb-exp-list"></ul>
      <p id="wb-exp-empty" class="muted wb-exp-empty">还没有已保存实验：运行成功后在运行卡点击「保存实验」。</p>
      <details class="wb-compare" id="wb-compare">
        <summary>比较已保存实验的参数差异</summary>
        <div class="wb-compare-controls">
          <select id="wb-compare-a" aria-label="实验 A"></select>
          <span class="wb-compare-vs">vs</span>
          <select id="wb-compare-b" aria-label="实验 B"></select>
          <button id="wb-compare-run" type="button" class="button wb-small-btn">比较</button>
        </div>
        <p id="wb-compare-error" class="wb-json-error" hidden></p>
        <div id="wb-compare-result" hidden></div>
      </details>
    `;

    this.listEl = this.mount.querySelector('#wb-exp-list');
    this.emptyEl = this.mount.querySelector('#wb-exp-empty');
    this.countEl = this.mount.querySelector('#wb-exp-count');
    this.selectA = this.mount.querySelector('#wb-compare-a');
    this.selectB = this.mount.querySelector('#wb-compare-b');
    this.compareErrorEl = this.mount.querySelector('#wb-compare-error');
    this.compareResultEl = this.mount.querySelector('#wb-compare-result');

    this.mount.querySelector('#wb-compare-run').addEventListener('click', () => {
      this.compareSelected();
    });
  }

  /** 用服务端列表刷新（保存/启动时调用）。 */
  setExperiments(list) {
    this.experiments = Array.isArray(list) ? list : [];
    this.countEl.textContent = this.experiments.length ? `（${this.experiments.length}）` : '';
    this.emptyEl.hidden = this.experiments.length > 0;
    this.renderList();
    this.renderCompareSelects();
    // 保留比较结果（列表刷新不主动清除；实验被删除的场景本版本不存在）。
  }

  addSaved() {
    // 保存后由宿主重新拉列表；此钩子仅为语义占位（保证调用方不关心内部状态）。
  }

  setActive(id) {
    this.activeId = id ?? null;
    for (const item of this.listEl.querySelectorAll('.wb-exp-item')) {
      item.classList.toggle('active', item.dataset.expId === this.activeId);
    }
  }

  renderList() {
    const fragment = document.createDocumentFragment();
    for (const exp of this.experiments) {
      const item = document.createElement('li');
      item.className = 'wb-exp-item';
      item.dataset.expId = exp.experimentId;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'wb-exp-open';
      const label = document.createElement('span');
      label.className = 'wb-exp-label';
      label.textContent = exp.label;
      const meta = document.createElement('span');
      meta.className = 'wb-exp-meta muted';
      meta.textContent = `第 ${exp.page} 页 · 保存于 ${formatTime(exp.createdAt)} · 耗时 ${exp.durationMs} ms · ${(exp.documentName ?? '').slice(0, 40)}`;
      button.append(label, meta);
      button.addEventListener('click', () => this.onOpen(exp.experimentId));
      item.append(button);
      fragment.append(item);
    }
    this.listEl.replaceChildren(fragment);
    this.setActive(this.activeId);
  }

  renderCompareSelects() {
    for (const select of [this.selectA, this.selectB]) {
      const previous = select.value;
      select.replaceChildren();
      for (const exp of this.experiments) {
        const option = document.createElement('option');
        option.value = exp.experimentId;
        option.textContent = `${exp.label}（第 ${exp.page} 页）`;
        select.append(option);
      }
      if (previous && this.experiments.some((e) => e.experimentId === previous)) select.value = previous;
      else if (select.selectedIndex < 0 && this.experiments.length > 0) select.selectedIndex = 0;
    }
    // B 默认选第二个实验（两个都有时）。
    if (this.experiments.length >= 2 && this.selectB.selectedIndex <= 0) {
      this.selectB.selectedIndex = 1;
    }
  }

  compareSelected() {
    this.compareErrorEl.hidden = true;
    this.compareResultEl.hidden = true;
    const a = this.experiments.find((e) => e.experimentId === this.selectA.value);
    const b = this.experiments.find((e) => e.experimentId === this.selectB.value);
    if (!a || !b) {
      this.compareErrorEl.textContent = '请选择两个已保存实验（至少保存两个实验后才能比较）。';
      this.compareErrorEl.hidden = false;
      return;
    }
    if (a.experimentId === b.experimentId) {
      this.compareErrorEl.textContent = '请选择两个不同的实验进行比较。';
      this.compareErrorEl.hidden = false;
      return;
    }
    this.renderCompare(a, b);
  }

  /** 逐字段对比两实验的生效配置 + 两侧对应信息（标签/页码/结果）。 */
  renderCompare(a, b) {
    const container = this.compareResultEl;
    container.replaceChildren();

    const correspondence = document.createElement('div');
    correspondence.className = 'wb-compare-correspondence';
    for (const exp of [a, b]) {
      const card = document.createElement('div');
      card.className = 'wb-compare-side';
      card.innerHTML = `
        <p class="wb-compare-side-label">${exp.label}</p>
        <p class="muted">第 ${exp.page} 页 · ${exp.documentName ?? ''}</p>
        <p class="muted">耗时 ${exp.durationMs} ms · parseId ${exp.parseId ? String(exp.parseId).slice(0, 12) : '–'}</p>
      `;
      correspondence.append(card);
    }
    container.append(correspondence);

    const keys = [...new Set([...Object.keys(a.config ?? {}), ...Object.keys(b.config ?? {})])];
    const diffs = keys.filter((key) => JSON.stringify(a.config?.[key]) !== JSON.stringify(b.config?.[key]));
    const table = document.createElement('table');
    table.className = 'wb-compare-table';
    const head = document.createElement('tr');
    for (const text of ['配置字段', a.label, b.label]) {
      const th = document.createElement('th');
      th.textContent = text;
      head.append(th);
    }
    table.append(head);
    for (const key of diffs) {
      const row = document.createElement('tr');
      for (const text of [key, formatValue(a.config?.[key]), formatValue(b.config?.[key])]) {
        const td = document.createElement('td');
        td.textContent = text;
        row.append(td);
      }
      table.append(row);
    }
    container.append(table);

    const summary = document.createElement('p');
    summary.className = 'muted wb-compare-summary';
    summary.textContent = diffs.length
      ? `共 ${diffs.length} 处生效配置差异（仅列出不同字段）。`
      : '两个实验的生效配置无差异。';
    container.append(summary);
    container.hidden = false;
  }
}
