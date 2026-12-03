const CSS_ESCAPE_SUPPORTED = typeof CSS !== 'undefined' && typeof CSS.escape === 'function';

/**
 * 转义 CSS 属性选择器值（用于 `[data-*="..."]` 拼接，防止特殊字符破坏选择器）。
 */
export function escapeSelector(value) {
  const str = String(value ?? '');
  return CSS_ESCAPE_SUPPORTED ? CSS.escape(str) : str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 默认目标语言（父规格：翻译默认中文；与服务端默认一致）。 */
export const DEFAULT_TARGET_LANGUAGE = 'zh';

/** 目标语言代码 → 展示名（未列举的代码原样展示）。 */
export const LANGUAGE_LABELS = { zh: '中文', en: 'English' };

/** 原文预览截断（前 60 字符 + …；完整文本在 title 悬浮展示）。 */
export function truncatePreview(text) {
  const t = String(text ?? '');
  return t.length > 60 ? `${t.slice(0, 60)}…` : t;
}
