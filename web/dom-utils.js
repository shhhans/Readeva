const CSS_ESCAPE_SUPPORTED = typeof CSS !== 'undefined' && typeof CSS.escape === 'function';

/**
 * 转义 CSS 属性选择器值（用于 `[data-*="..."]` 拼接，防止特殊字符破坏选择器）。
 */
export function escapeSelector(value) {
  const str = String(value ?? '');
  return CSS_ESCAPE_SUPPORTED ? CSS.escape(str) : str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
