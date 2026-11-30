import { CONVERT_OPTIONS } from './docling.js';

/**
 * 实验台配置目录（Issue #31，父规格 #29 用户故事 6–15、28）。
 *
 * 字段全集、默认值与可选分支来自**运行服务实际 Docling 版本**（docling 服务
 * `GET /config-catalog` 端点在运行时自省；见 docling_service/main.py）。
 * 本模块只做三件事，不持有任何 Docling 知识硬编码目录：
 *
 * 1. **实验台基线**：工作台需要 json_content 才能展示内容块，因此 to_formats /
 *    image_export_mode 以 CONVERT_OPTIONS 为基线覆盖服务默认（normalize 时覆盖
 *    exposed default，保证「默认值」与实际运行一致）；
 * 2. **归组与展示元数据**：按字段 key 模式归入稳定分组（未知 key 落入「其他」，
 *    对版本升级保持鲁棒）；
 * 3. **校验与生效配置**：运行提交的配置按目录校验（未知字段 / 类型 / 枚举选项），
 *    并补齐全部默认值得到「实际生效配置」快照（to_formats 始终并入 json）。
 */

/** 实验台基线（与阅读器 CONVERT_OPTIONS 同源）：内容块展示依赖 json 输出。 */
export const WORKBENCH_BASELINE = { to_formats: [...CONVERT_OPTIONS.to_formats], image_export_mode: CONVERT_OPTIONS.image_export_mode };

/** 实验台基线说明（覆盖服务默认时在字段描述中追加）。 */
const BASELINE_NOTES = {
  to_formats: '实验台默认包含 json 输出以供内容块检查；其他格式为额外输出。',
  image_export_mode: '实验台默认 embedded（图片以内嵌 data URI 返回，供原页检查展示）。',
};

/** 已知字段中文标题；未收录字段直接用 key（对版本升级鲁棒）。 */
const FIELD_TITLES = {
  to_formats: '输出格式',
  image_export_mode: '图片导出方式',
  ocr: '启用 OCR',
  force_ocr: '强制整页 OCR',
  ocr_mode: 'OCR 区域模式',
  ocr_lang: 'OCR 语言',
  ocr_engine: 'OCR 引擎',
  table_mode: '表格识别模式',
  pipeline: '解析管线',
  vlm_model: 'VLM 模型',
  do_formula_enrichment: '公式增强',
  do_code_enrichment: '代码增强',
  do_picture_description: '图片描述',
  do_picture_classification: '图片分类',
  do_chart_extraction: '图表提取',
  document_timeout: '单文档超时（秒）',
  images_scale: '图片缩放系数',
  generate_picture_images: '生成图片资源',
};

/** 分组定义：按 key 模式匹配（首个命中生效），未命中落「其他」。 */
const GROUPS = [
  { id: 'output', label: '输出格式与图片资源', match: [/^to_formats$/, /^image_export/, /^return_/, /^md_/, /^html_/, /_images$/, /^images_scale$/] },
  { id: 'ocr', label: '文字识别（OCR）', match: [/^ocr/, /^force_ocr$/] },
  { id: 'table', label: '表格识别', match: [/^table/] },
  { id: 'pipeline', label: '解析管线', match: [/^pipeline$/, /^pdf_backend$/, /^document_timeout$/, /^generate_/, /^accelerator/, /^artifacts/] },
  { id: 'models', label: '模型与增强分支', match: [/vlm|model|formula|code|picture|chart|layout|enrich|classification/] },
];

const OTHER_GROUP = { id: 'other', label: '其他配置' };

function assignGroup(key) {
  for (const group of GROUPS) {
    if (group.match.some((pattern) => pattern.test(key))) return group;
  }
  return OTHER_GROUP;
}

function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => clone(item));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = clone(v);
  return out;
}

function validChoiceSet(choices) {
  return Array.isArray(choices) && choices.every((c) => c && typeof c.value === 'string' && typeof c.value !== '');
}

/**
 * 归一化运行服务返回的配置目录（/config-catalog 载荷）。
 * 服务不可达或载荷无效时返回 null（实验台降级：不展示目录、运行退回基线快照）。
 *
 * 返回 { version, groups: [{ id, label, fields }], fields: [fieldView] }；
 * fieldView = { key, type, itemType, choices, default, title, description, requires, group }。
 */
export function normalizeCatalog(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.fields)) return null;
  const fields = [];
  for (const raw of payload.fields) {
    if (!raw || typeof raw.key !== 'string' || !raw.key) return null;
    const type = raw.type;
    if (!['boolean', 'integer', 'number', 'string', 'array'].includes(type)) return null;
    if (raw.choices !== undefined && raw.choices !== null && !validChoiceSet(raw.choices)) return null;
    const field = {
      key: raw.key,
      type,
      itemType: type === 'array' ? (raw.itemType ?? 'string') : undefined,
      choices: raw.choices ? raw.choices.map((c) => ({ value: c.value, label: c.label ?? c.value, deps: Array.isArray(c.deps) ? c.deps : [] , note: c.note ?? null })) : undefined,
      // 字段级依赖（布尔模型项启用后的资源需求）：透传供 UI 展示可用状态。
      deps: Array.isArray(raw.deps) ? raw.deps : undefined,
      default: raw.default === undefined ? undefined : clone(raw.default),
      title: FIELD_TITLES[raw.key] ?? raw.title ?? raw.key,
      description: typeof raw.description === 'string' ? raw.description : '',
      requires: raw.requires && typeof raw.requires.key === 'string' && Array.isArray(raw.requires.values)
        ? { key: raw.requires.key, values: raw.requires.values }
        : null,
    };
    // 实验台基线覆盖（服务默认 ≠ 实验台实际默认时，exposed default 以基线为准）。
    if (field.key in WORKBENCH_BASELINE) {
      field.default = clone(WORKBENCH_BASELINE[field.key]);
      field.description = [field.description, BASELINE_NOTES[field.key]].filter(Boolean).join(' ');
    }
    fields.push(field);
  }
  if (fields.length === 0) return null;

  // 分组视图（每组保持服务返回顺序；空组不出现）。
  const buckets = new Map();
  for (const field of fields) {
    const group = assignGroup(field.key);
    if (!buckets.has(group.id)) buckets.set(group.id, { id: group.id, label: group.label, fields: [] });
    buckets.get(group.id).fields.push(field);
  }
  const groups = [...buckets.values()];
  return { version: typeof payload.version === 'string' ? payload.version : null, groups, fields };
}

/**
 * 按目录校验实验配置（控件/JSON 编辑的同一份配置）。
 * 返回 { ok, errors }；errors: [{ key, error, message }]（UI 直接展示 message）。
 */
export function validateConfig(config, fields) {
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { ok: false, errors: [{ key: null, error: 'not-object', message: '配置必须是一个 JSON 对象（键值对）' }] };
  }
  const byKey = new Map(fields.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(config)) {
    const field = byKey.get(key);
    if (!field) {
      errors.push({ key, error: 'unknown-field', message: `未知配置字段「${key}」：不在运行服务支持的全部 PDF 管线配置内，请检查拼写` });
      continue;
    }
    if (value === null || value === undefined) {
      errors.push({ key, error: 'null-value', message: `字段「${field.title}」（${key}）不能为 null/undefined：不修改请直接省略该字段` });
      continue;
    }
    switch (field.type) {
      case 'boolean':
        if (typeof value !== 'boolean') errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）必须是布尔值 true/false` });
        break;
      case 'integer':
        if (!Number.isInteger(value)) errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）必须是整数` });
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）必须是数字` });
        break;
      case 'string':
        if (typeof value !== 'string' || value.trim() === '') {
          errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）必须是非空字符串` });
          break;
        }
        if (field.choices && !field.choices.some((c) => c.value === value)) {
          errors.push({ key, error: 'invalid-choice', message: `字段「${field.title}」（${key}）值「${value}」不是有效选项（可选：${field.choices.map((c) => c.value).join('、')}）` });
        }
        break;
      case 'array': {
        if (!Array.isArray(value)) {
          errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）必须是数组` });
          break;
        }
        if (value.length > 64) {
          errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）数组长度超过上限（64）` });
          break;
        }
        for (const [index, item] of value.entries()) {
          if (field.itemType === 'integer' && !Number.isInteger(item)) {
            errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）第 ${index + 1} 项必须是整数` });
          } else if (field.itemType === 'string') {
            if (typeof item !== 'string' || item.trim() === '') {
              errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）第 ${index + 1} 项必须是非空字符串` });
            } else if (field.choices && !field.choices.some((c) => c.value === item)) {
              errors.push({ key, error: 'invalid-choice', message: `字段「${field.title}」（${key}）第 ${index + 1} 项「${item}」不是有效选项（可选：${field.choices.map((c) => c.value).join('、')}）` });
            }
          }
        }
        break;
      }
      default:
        errors.push({ key, error: 'invalid-type', message: `字段「${field.title}」（${key}）类型不受支持` });
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 组装「实际生效配置」：目录全部字段补默认值（含实验台基线）+ 实验提交的覆盖值；
 * to_formats 始终并入 json（内容块展示依赖）。返回完整配置对象（运行固定它）。
 */
export function buildEffectiveConfig(config, fields) {
  const effective = {};
  for (const field of fields) {
    if (field.default !== undefined) effective[field.key] = clone(field.default);
  }
  for (const [key, value] of Object.entries(config ?? {})) {
    effective[key] = clone(value);
  }
  if (Array.isArray(effective.to_formats) && !effective.to_formats.includes('json')) {
    effective.to_formats = [...effective.to_formats, 'json'];
  }
  return effective;
}

/** 服务不可达/无目录时的兜底快照（与 #30 行为一致：仅基线 + 提交值浅合并）。 */
export function fallbackEffectiveConfig(config) {
  return { ...CONVERT_OPTIONS, ...(config ?? {}) };
}
