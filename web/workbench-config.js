/**
 * 实验台配置面板（Issue #31，父规格 #29 用户故事 6–15）。
 *
 * 配置目录来自运行服务实际 Docling 版本（服务端 /api/workbench/config）。面板
 * 维护**同一份配置状态**：分组控件与完整 JSON 编辑双向同步（控件改动重写 JSON，
 * JSON 应用后重建控件），非法 JSON / 非法配置给出明确提示且不改动当前配置。
 *
 * 每个字段展示默认值与当前值（偏离默认标记「已改」）；可选模型/引擎分支按
 * requires 条件显隐；选中分支的依赖资源状态（可用/缺少）随选择刷新——缺少时
 * 提示「需自行准备」，本面板绝不安装依赖或下载模型。
 */

const MAX_FIELD_LENGTH = 200;
const MAX_ARRAY_LENGTH = 64;

function formatValue(value) {
  if (value === undefined || value === null) return '（未设置）';
  if (Array.isArray(value)) return value.length ? JSON.stringify(value) : '（空数组）';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function valuesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** 默认配置（目录全部字段的 default）。 */
function defaultsOf(fields) {
  const values = {};
  for (const field of fields) {
    if (field.default !== undefined) values[field.key] = clone(field.default);
  }
  return values;
}

export class WorkbenchConfigPanel {
  constructor({ mount, onChange } = {}) {
    this.mount = mount;
    this.onChange = onChange ?? (() => {});
    this.service = null; // { configured, reachable, version, error }
    this.catalog = null; // { groups, fields }
    this.resources = []; // [{ id, label, kind, available, note }]
    this.values = {}; // 当前配置（完整，含默认值）
    this.jsonError = '';

    this.mount.innerHTML = `
      <div class="wb-config-head">
        <span id="wb-config-version" class="wb-config-version muted"></span>
        <span id="wb-config-modified" class="wb-config-modified" hidden></span>
        <button id="wb-config-reset" type="button" class="button wb-small-btn" title="全部字段恢复默认值">重置为默认</button>
      </div>
      <p id="wb-config-unavailable" class="wb-notice" hidden></p>
      <div id="wb-config-groups" class="wb-config-groups"></div>
      <details class="wb-json" id="wb-json-editor">
        <summary>完整 JSON 编辑（与上方控件表达同一配置）</summary>
        <textarea id="wb-config-json" rows="14" spellcheck="false" aria-label="配置 JSON"></textarea>
        <div class="wb-json-actions">
          <button id="wb-json-apply" type="button" class="button primary wb-small-btn">应用 JSON</button>
          <span class="muted wb-json-hint">应用后同步到控件；运行时以服务端校验补齐后的实际生效配置为准</span>
        </div>
        <p id="wb-json-error" class="wb-json-error" hidden></p>
      </details>
      <div class="wb-resources">
        <h3 class="wb-section-title">依赖与资源状态</h3>
        <p class="muted wb-resources-hint">缺少的资源由使用者自行准备（安装依赖 / 准备模型工件）；本实验台不会自动安装或下载。</p>
        <ul id="wb-resource-list" class="wb-resource-list"></ul>
      </div>
    `;

    this.groupsEl = this.mount.querySelector('#wb-config-groups');
    this.jsonEl = this.mount.querySelector('#wb-config-json');
    this.jsonErrorEl = this.mount.querySelector('#wb-json-error');
    this.versionEl = this.mount.querySelector('#wb-config-version');
    this.modifiedEl = this.mount.querySelector('#wb-config-modified');
    this.unavailableEl = this.mount.querySelector('#wb-config-unavailable');
    this.resourceListEl = this.mount.querySelector('#wb-resource-list');

    this.mount.querySelector('#wb-json-apply').addEventListener('click', () => {
      this.applyJson(this.jsonEl.value);
    });
    this.mount.querySelector('#wb-config-reset').addEventListener('click', () => {
      this.resetToDefaults();
    });
    this.jsonEl.addEventListener('input', () => {
      // 手动编辑 JSON 期间清除旧错误（尚未应用，不改动控件）。
      this.setJsonError('');
    });
  }

  /* ---------------- 目录与渲染 ---------------- */

  /** 载入配置目录（服务端归一化产物）；目录不可用时显示明确提示。 */
  setCatalog({ service, catalog, resources }) {
    this.service = service ?? null;
    this.catalog = catalog ?? null;
    this.resources = Array.isArray(resources) ? resources : [];
    this.values = this.catalog ? defaultsOf(this.catalog.fields) : {};

    const version = this.service?.reachable ? this.service.version : null;
    this.versionEl.textContent = version
      ? `Docling ${version}（运行服务实际版本）`
      : '';
    if (!this.service?.configured) {
      this.unavailableEl.textContent =
        '解析服务未配置：启动独立 Docling 服务并在服务端设置 READEVA_DOCLING_URL 后，才能加载配置目录并运行实验。';
      this.unavailableEl.hidden = false;
    } else if (!this.service?.reachable || !this.catalog) {
      this.unavailableEl.textContent = `配置目录不可用：${this.service?.error ?? '运行服务未提供配置目录'}（运行将退回基础输出配置）。`;
      this.unavailableEl.hidden = false;
    } else {
      this.unavailableEl.hidden = true;
    }

    this.groupsEl.replaceChildren();
    if (this.catalog) {
      for (const group of this.catalog.groups) {
        this.groupsEl.append(this.buildGroup(group));
      }
    }
    this.renderResources();
    this.renderJson();
    this.renderModified();
    this.onChange(this.getConfig());
  }

  buildGroup(group) {
    const details = document.createElement('details');
    details.className = 'wb-config-group';
    details.dataset.group = group.id;
    // 默认展开（全部配置一览）；分组折叠能力保留（可收起找到相关设置）。
    details.open = true;
    const summary = document.createElement('summary');
    const name = document.createElement('span');
    name.className = 'wb-group-name';
    name.textContent = group.label;
    const count = document.createElement('span');
    count.className = 'wb-group-count muted';
    summary.append(name, count);
    details.append(summary);
    const body = document.createElement('div');
    body.className = 'wb-group-body';
    for (const field of group.fields) body.append(this.buildField(field));
    details.append(body);
    this.refreshGroupSummary(details, group);
    return details;
  }

  visibleFields(group) {
    return group.fields.filter((field) => this.fieldVisible(field));
  }

  fieldVisible(field) {
    if (!field.requires) return true;
    return field.requires.values.includes(this.values[field.requires.key]);
  }

  refreshGroupSummary(details, group) {
    const total = this.visibleFields(group).length;
    const modified = this.visibleFields(group).filter((f) => !valuesEqual(this.values[f.key], f.default)).length;
    const count = details.querySelector('.wb-group-count');
    if (count) count.textContent = `${total} 项 · 已改 ${modified}`;
  }

  buildField(field) {
    const wrap = document.createElement('div');
    wrap.className = 'wb-field';
    wrap.dataset.key = field.key;

    const head = document.createElement('div');
    head.className = 'wb-field-head';
    const title = document.createElement('span');
    title.className = 'wb-field-title';
    title.textContent = field.title;
    const modifiedTag = document.createElement('span');
    modifiedTag.className = 'wb-field-modified';
    modifiedTag.textContent = '已改';
    modifiedTag.hidden = true;
    const defaultTag = document.createElement('span');
    defaultTag.className = 'wb-field-default muted';
    defaultTag.textContent = `默认: ${formatValue(field.default)}`;
    head.append(title, modifiedTag, defaultTag);
    wrap.append(head);

    wrap.append(this.buildControl(field));

    if (field.description) {
      const desc = document.createElement('p');
      desc.className = 'wb-field-desc muted';
      desc.textContent = field.description;
      wrap.append(desc);
    }

    const deps = document.createElement('div');
    deps.className = 'wb-field-deps';
    wrap.append(deps);

    this.refreshField(wrap, field);
    // requires 条件显隐的初始状态（如 vlm_model 默认随 pipeline=standard 隐藏）。
    wrap.hidden = !this.fieldVisible(field);
    return wrap;
  }

  buildControl(field) {
    const control = document.createElement('div');
    control.className = 'wb-control';
    if (field.type === 'boolean') {
      const label = document.createElement('label');
      label.className = 'wb-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.key = field.key;
      input.checked = this.values[field.key] === true;
      input.addEventListener('change', () => {
        this.setValues({ [field.key]: input.checked }, { source: 'control' });
      });
      label.append(input, document.createTextNode(field.title));
      control.append(label);
    } else if (field.choices) {
      if (field.type === 'array') {
        // 多选枚举（如输出格式）：checkbox 组。
        for (const choice of field.choices) {
          const label = document.createElement('label');
          label.className = 'wb-check wb-check-inline';
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.dataset.key = field.key;
          input.dataset.choice = choice.value;
          const current = Array.isArray(this.values[field.key]) ? this.values[field.key] : [];
          input.checked = current.includes(choice.value);
          input.addEventListener('change', () => {
            const next = new Set(
              Array.isArray(this.values[field.key]) ? this.values[field.key] : [],
            );
            if (input.checked) next.add(choice.value);
            else next.delete(choice.value);
            this.setValues({ [field.key]: [...next] }, { source: 'control' });
          });
          label.append(input, document.createTextNode(choice.label));
          control.append(label);
        }
      } else {
        // 单选枚举（如引擎/管线分支）：select。
        const select = document.createElement('select');
        select.dataset.key = field.key;
        for (const choice of field.choices) {
          const option = document.createElement('option');
          option.value = choice.value;
          option.textContent = choice.label;
          select.append(option);
        }
        select.value = typeof this.values[field.key] === 'string' ? this.values[field.key] : field.choices[0]?.value;
        select.addEventListener('change', () => {
          this.setValues({ [field.key]: select.value }, { source: 'control' });
        });
        control.append(select);
      }
    } else if (field.type === 'array') {
      // 自由数组（如整数列表）：逗号分隔文本输入。
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.key = field.key;
      const current = Array.isArray(this.values[field.key]) ? this.values[field.key] : [];
      input.value = current.join(', ');
      input.placeholder = field.itemType === 'integer' ? '如 2, 5, 8' : '逗号分隔';
      input.addEventListener('change', () => {
        const text = input.value.trim();
        if (text === '') {
          this.setValues({ [field.key]: [] }, { source: 'control' });
          return;
        }
        if (field.itemType === 'integer') {
          const parts = text.split(',').map((piece) => piece.trim()).filter(Boolean);
          const numbers = parts.map((piece) => Number(piece));
          if (parts.length === 0 || numbers.some((n) => !Number.isInteger(n))) {
            this.setJsonError(`字段「${field.title}」需为整数列表（逗号分隔），未应用本次输入`);
            input.value = (Array.isArray(this.values[field.key]) ? this.values[field.key] : []).join(', ');
            return;
          }
          this.setValues({ [field.key]: numbers }, { source: 'control' });
        } else {
          this.setValues(
            { [field.key]: text.split(',').map((piece) => piece.trim()).filter(Boolean) },
            { source: 'control' },
          );
        }
      });
      control.append(input);
    } else if (field.type === 'integer' || field.type === 'number') {
      const input = document.createElement('input');
      input.type = 'number';
      input.step = field.type === 'integer' ? '1' : 'any';
      input.dataset.key = field.key;
      input.value = this.values[field.key] ?? '';
      input.addEventListener('change', () => {
        const raw = input.value.trim();
        if (raw === '') {
          this.setValues({ [field.key]: field.default ?? (field.type === 'integer' ? 0 : 0) }, { source: 'control' });
          return;
        }
        const num = Number(raw);
        if (!Number.isFinite(num) || (field.type === 'integer' && !Number.isInteger(num))) {
          this.setJsonError(`字段「${field.title}」需为${field.type === 'integer' ? '整数' : '数字'}，未应用本次输入`);
          input.value = String(this.values[field.key] ?? '');
          return;
        }
        this.setValues({ [field.key]: num }, { source: 'control' });
      });
      control.append(input);
    } else {
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.key = field.key;
      input.value = typeof this.values[field.key] === 'string' ? this.values[field.key] : '';
      input.addEventListener('change', () => {
        this.setValues({ [field.key]: input.value.trim() }, { source: 'control' });
      });
      control.append(input);
    }
    return control;
  }

  /** 刷新单字段展示：默认值/已改标记/依赖状态（随配置值与资源状态变化）。 */
  refreshField(wrap, field) {
    const modified = !valuesEqual(this.values[field.key], field.default);
    const modifiedTag = wrap.querySelector('.wb-field-modified');
    if (modifiedTag) modifiedTag.hidden = !modified;
    wrap.classList.toggle('modified', modified);

    const depsEl = wrap.querySelector('.wb-field-deps');
    if (!depsEl) return;
    depsEl.replaceChildren();
    const deps = this.depsForCurrentValue(field);
    if (deps.length === 0) return;
    const label = document.createElement('span');
    label.className = 'wb-deps-label muted';
    label.textContent = '当前分支依赖：';
    depsEl.append(label);
    for (const resource of deps) {
      const badge = document.createElement('span');
      badge.className = `wb-dep-badge ${resource?.available ? 'ok' : 'missing'}`;
      const note = resource?.available ? '' : `：${resource?.note ?? '资源缺失，需自行准备'}`;
      badge.textContent = `${resource?.label ?? resource?.id ?? '未知'} ${resource?.available ? '可用' : '缺少'}${note}`;
      if (resource && !resource.available) badge.title = resource.note ?? '缺少资源，需自行准备';
      depsEl.append(badge);
    }
    depsEl.hidden = false;
  }

  /** 当前值对应的依赖资源列表（枚举取选中分支 deps；布尔模型项取字段 deps）。 */
  depsForCurrentValue(field) {
    if (field.choices) {
      const choice = field.choices.find((c) => c.value === this.values[field.key]);
      if (field.type === 'array') {
        const current = Array.isArray(this.values[field.key]) ? this.values[field.key] : [];
        const ids = [...new Set(current.flatMap((value) => field.choices.find((c) => c.value === value)?.deps ?? []))];
        return ids.map((id) => this.resourceById(id)).filter(Boolean);
      }
      return (choice?.deps ?? []).map((id) => this.resourceById(id)).filter(Boolean);
    }
    if (Array.isArray(field.deps) && field.deps.length > 0) {
      // 布尔/标量模型项：仅当启用（truthy 且非空数组）时展示依赖。
      const active = field.type === 'boolean' ? this.values[field.key] === true : Boolean(this.values[field.key]);
      if (!active) return [];
      return field.deps.map((id) => this.resourceById(id)).filter(Boolean);
    }
    return [];
  }

  resourceById(id) {
    return this.resources.find((resource) => resource.id === id) ?? null;
  }

  renderResources() {
    this.resourceListEl.replaceChildren();
    if (!this.resources.length) {
      const item = document.createElement('li');
      item.className = 'muted';
      item.textContent = this.catalog ? '运行服务未提供资源探测信息。' : '配置目录不可用，无资源状态。';
      this.resourceListEl.append(item);
      return;
    }
    for (const resource of this.resources) {
      const item = document.createElement('li');
      item.className = 'wb-resource';
      const badge = document.createElement('span');
      badge.className = `wb-dep-badge ${resource.available ? 'ok' : 'missing'}`;
      badge.textContent = resource.available ? '可用' : '缺少';
      const label = document.createElement('span');
      label.className = 'wb-resource-label';
      label.textContent = resource.label;
      item.append(badge, label);
      if (!resource.available && resource.note) {
        const note = document.createElement('p');
        note.className = 'wb-resource-note muted';
        note.textContent = resource.note;
        item.append(note);
      }
      this.resourceListEl.append(item);
    }
  }

  /* ---------------- 配置状态与双向同步 ---------------- */

  renderJson() {
    this.jsonEl.value = JSON.stringify(this.values, null, 2);
  }

  renderModified() {
    if (!this.catalog) return;
    const modified = this.catalog.fields.filter((f) => !valuesEqual(this.values[f.key], f.default)).length;
    this.modifiedEl.hidden = modified === 0;
    this.modifiedEl.textContent = modified > 0 ? `已修改 ${modified} 项` : '';
    for (const details of this.groupsEl.querySelectorAll('.wb-config-group')) {
      const groupId = details.dataset.group;
      const group = this.catalog.groups.find((g) => g.id === groupId);
      if (group) this.refreshGroupSummary(details, group);
    }
  }

  /** 更新配置状态（统一入口）：重建控件可见性 + JSON + 依赖状态，并回调。 */
  setValues(nextValues, { source } = {}) {
    if (!this.catalog) return;
    const known = new Set(this.catalog.fields.map((f) => f.key));
    for (const [key, value] of Object.entries(nextValues ?? {})) {
      if (!known.has(key)) continue;
      this.values[key] = clone(value);
    }
    // requires 条件显隐 + 字段级刷新。
    for (const details of this.groupsEl.querySelectorAll('.wb-config-group')) {
      const group = this.catalog.groups.find((g) => g.id === details.dataset.group);
      if (!group) continue;
      for (const fieldEl of details.querySelectorAll('.wb-field')) {
        const field = this.catalog.fields.find((f) => f.key === fieldEl.dataset.key);
        if (!field) continue;
        fieldEl.hidden = !this.fieldVisible(field);
        this.refreshField(fieldEl, field);
        this.syncControl(fieldEl, field);
      }
      this.refreshGroupSummary(details, group);
    }
    this.renderJson();
    this.renderModified();
    this.setJsonError('');
    if (source === 'control' || source === 'json') this.onChange(this.getConfig());
  }

  /** 把当前值同步进控件（JSON 应用 / 配置恢复后调用）。 */
  syncControl(fieldEl, field) {
    const value = this.values[field.key];
    if (field.type === 'boolean') {
      const input = fieldEl.querySelector('input[type="checkbox"]');
      if (input) input.checked = value === true;
      return;
    }
    if (field.choices && field.type !== 'array') {
      const select = fieldEl.querySelector('select');
      if (select) select.value = typeof value === 'string' ? value : field.choices[0]?.value;
      return;
    }
    if (field.choices && field.type === 'array') {
      const current = Array.isArray(value) ? value : [];
      for (const input of fieldEl.querySelectorAll('input[type="checkbox"]')) {
        input.checked = current.includes(input.dataset.choice);
      }
      return;
    }
    const input = fieldEl.querySelector('input');
    if (!input) return;
    if (Array.isArray(value)) input.value = value.join(', ');
    else if (value === undefined || value === null) input.value = '';
    else input.value = String(value);
  }

  /** 客户端校验（与服务端同规则）：未知字段/类型/枚举选项 → 明确错误列表。 */
  validateConfig(config) {
    const errors = [];
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return ['配置必须是一个 JSON 对象（键值对）'];
    }
    const byKey = new Map(this.catalog.fields.map((f) => [f.key, f]));
    for (const [key, value] of Object.entries(config)) {
      const field = byKey.get(key);
      if (!field) {
        errors.push(`未知配置字段「${key}」：不在运行服务支持的全部 PDF 管线配置内，请检查拼写`);
        continue;
      }
      if (value === null || value === undefined) {
        errors.push(`字段「${field.title}」（${key}）不能为 null/undefined：不修改请直接省略该字段`);
        continue;
      }
      const title = field.title;
      if (field.type === 'boolean' && typeof value !== 'boolean') {
        errors.push(`字段「${title}」（${key}）必须是布尔值 true/false`);
      } else if (field.type === 'integer' && !Number.isInteger(value)) {
        errors.push(`字段「${title}」（${key}）必须是整数`);
      } else if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
        errors.push(`字段「${title}」（${key}）必须是数字`);
      } else if (field.type === 'string') {
        if (typeof value !== 'string' || value.trim() === '') errors.push(`字段「${title}」（${key}）必须是非空字符串`);
        else if (field.choices && !field.choices.some((c) => c.value === value)) {
          errors.push(`字段「${title}」（${key}）值「${value}」不是有效选项（可选：${field.choices.map((c) => c.value).join('、')}）`);
        }
      } else if (field.type === 'array') {
        if (!Array.isArray(value)) errors.push(`字段「${title}」（${key}）必须是数组`);
        else if (value.length > MAX_ARRAY_LENGTH) errors.push(`字段「${title}」（${key}）数组长度超过上限`);
        else {
          value.forEach((item, index) => {
            if (field.itemType === 'integer' && !Number.isInteger(item)) {
              errors.push(`字段「${title}」（${key}）第 ${index + 1} 项必须是整数`);
            } else if (field.itemType === 'string') {
              if (typeof item !== 'string' || item.trim() === '') errors.push(`字段「${title}」（${key}）第 ${index + 1} 项必须是非空字符串`);
              else if (field.choices && !field.choices.some((c) => c.value === item)) {
                errors.push(`字段「${title}」（${key}）第 ${index + 1} 项「${item}」不是有效选项`);
              }
            }
          });
        }
      }
      if (typeof value === 'string' && value.length > MAX_FIELD_LENGTH) {
        errors.push(`字段「${title}」（${key}）长度超过上限`);
      }
    }
    return errors;
  }

  /** 应用 JSON 文本：解析 + 校验 → 更新配置（非法时不改动控件并明确提示）。 */
  applyJson(text) {
    if (!this.catalog) {
      this.setJsonError('配置目录不可用，无法应用 JSON');
      return false;
    }
    let config;
    try {
      config = JSON.parse(text);
    } catch (err) {
      this.setJsonError(`JSON 解析失败：${err.message}（请修正语法后重新应用；当前控件配置未改动）`);
      return false;
    }
    const errors = this.validateConfig(config);
    if (errors.length > 0) {
      this.setJsonError(
        `配置校验失败（共 ${errors.length} 处问题，未应用）：\n${errors.map((e) => `· ${e}`).join('\n')}`,
      );
      return false;
    }
    this.setValues(config, { source: 'json' });
    this.onChange(this.getConfig());
    return true;
  }

  setJsonError(message) {
    this.jsonError = message;
    this.jsonErrorEl.textContent = message;
    this.jsonErrorEl.hidden = !message;
  }

  resetToDefaults() {
    if (!this.catalog) return;
    this.setValues(defaultsOf(this.catalog.fields), { source: 'control' });
    this.onChange(this.getConfig());
  }

  /** 当前配置（完整快照；控件与 JSON 的同一份状态）。 */
  getConfig() {
    return clone(this.values);
  }

  getFields() {
    return this.catalog?.fields ?? [];
  }

  /** 生效配置与默认值的差异摘要（结果卡展示用）。 */
  diffFromDefaults(config) {
    if (!this.catalog) return [];
    const diffs = [];
    for (const field of this.catalog.fields) {
      const value = config?.[field.key];
      if (value === undefined) continue;
      if (!valuesEqual(value, field.default)) diffs.push(`${field.key}=${formatValue(value)}`);
    }
    return diffs;
  }
}
