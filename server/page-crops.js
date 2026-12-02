/**
 * 图片区域原页裁剪生成（Issue #36）。
 *
 * AC1 要求图片区域显示「原页裁剪图」：解析服务（Docling）为携带栅格内容的图片
 * 提供内嵌裁剪（generate_picture_images + images_scale=2.0，落在图片块的
 * image.uri data URI）；**矢量图等未提供内嵌裁剪的图片区域**由本模块在解析
 * 成果落盘前补齐——按区域**原始框**（Heron 原始预测 bbox，与阅读器覆盖层同一
 * 边界）从单页 PDF 渲染生成原页裁剪，写入 `layout.regions[].crop`。
 *
 * 关键约束：
 * - **裁剪不参与解析身份**：parseId 仍只由 blocks 决定（译文绑定/成果包兼容），
 *   裁剪落在 layout 字段——相同内容重解析（parseId 不变）时译文保留语义不受
 *   裁剪生成影响（AC9 与 #9 既有约定一致）；
 * - **复用既有依赖**：渲染使用 pdfjs-dist（服务端本就托管其静态资源）与
 *   @napi-rs/canvas（pdfjs-dist 的 optionalDependency，本机已随依赖树安装），
 *   不引入新依赖、不下载模型；
 * - **尽力而为的降级边界**：仅当区域位置无效（缺 bbox/退化/出页）或渲染失败
 *   （依赖缺失/损坏 PDF）时不生成裁剪——阅读器对图片区域沿用占位降级；
 *   其余有效位置的图片区域一律补齐原页裁剪。
 *
 * 裁剪边界与显示一致：区域 bbox（PDF 点距，coordOrigin 显式翻转，同
 * page-linkage 的换算语义）× CROP_SCALE（2.0，与 Docling images_scale 对齐）。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CROP_SCALE = 2;
/** 单页渲染 + 裁剪的安全上限（毫秒）：超时按渲染失败降级，不阻塞解析任务。 */
const RENDER_TIMEOUT_MS = 60_000;

/** 解析记录的图片区域目标：label picture + 有效 bbox + 尚无可用裁剪。 */
function collectCropTargets(layout, blocks) {
  const regions = Array.isArray(layout?.regions) ? layout.regions : [];
  const blockById = new Map((blocks ?? []).map((block) => [block?.id, block]));
  const usableUri = (uri) =>
    typeof uri === 'string' && (uri.startsWith('data:') || /^https?:\/\//i.test(uri));
  return regions.filter((region) => {
    if (region?.label !== 'picture') return false;
    if (usableUri(region?.crop?.uri)) return false;
    const bbox = region?.bbox;
    if (
      !bbox ||
      ![bbox.l, bbox.t, bbox.r, bbox.b].every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      return false; // 位置无效：降级占位（阅读器口径一致）
    }
    if (!(bbox.r > bbox.l)) return false;
    if (bbox.coordOrigin === 'BOTTOMLEFT' ? !(bbox.t > bbox.b) : !(bbox.b > bbox.t)) return false;
    // 区域映射的图片块已携带可用裁剪（data URI / http(s)）时无需重复生成。
    const blockIds = Array.isArray(region.blockIds) ? region.blockIds : [];
    const hasBlockCrop = blockIds.some((id) => usableUri(blockById.get(id)?.image?.uri));
    return !hasBlockCrop;
  });
}

/** 区域 bbox（PDF 点距）→ 渲染像素裁剪矩形（与 page-linkage 换算语义一致）。 */
function regionToPixelRect(bbox, { scale, canvasWidth, canvasHeight, pageWidthPt, pageHeightPt }) {
  const left = bbox.l * scale;
  let top;
  let height;
  if (bbox.coordOrigin === 'BOTTOMLEFT') {
    top = (pageHeightPt - bbox.t) * scale;
    height = (bbox.t - bbox.b) * scale;
  } else {
    top = bbox.t * scale;
    height = (bbox.b - bbox.t) * scale;
  }
  const width = (bbox.r - bbox.l) * scale;
  const sx = Math.max(0, Math.floor(left));
  const sy = Math.max(0, Math.floor(top));
  const ex = Math.min(canvasWidth, Math.ceil(left + width));
  const ey = Math.min(canvasHeight, Math.ceil(top + height));
  const w = ex - sx;
  const h = ey - sy;
  if (!(w > 0 && h > 0)) return null; // 完全出页：位置无效降级
  return { sx, sy, w, h };
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 为 layout 中缺裁剪的有效图片区域生成原页裁剪（就地写入 region.crop）。
 * 返回是否发生了修改；渲染/裁剪失败抛错（调用方降级并记日志）。
 */
export async function attachRegionCrops({ pageBytes, layout, blocks }) {
  if (!layout || !Array.isArray(layout.regions) || !pageBytes) return false;
  const targets = collectCropTargets(layout, blocks);
  if (targets.length === 0) return false;

  // 惰性加载（渲染依赖仅在确需生成裁剪时引入；缺失时按解析失败路径降级）。
  const { createCanvas } = await import('@napi-rs/canvas');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const assetsRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    'pdfjs-dist',
  );

  const doc = await getDocument({
    data: new Uint8Array(pageBytes),
    standardFontDataUrl: path.join(assetsRoot, 'standard_fonts') + path.sep,
    cMapUrl: path.join(assetsRoot, 'cmaps') + path.sep,
    cMapPacked: true,
  }).promise;
  try {
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale: CROP_SCALE });
    const canvasWidth = Math.max(1, Math.ceil(viewport.width));
    const canvasHeight = Math.max(1, Math.ceil(viewport.height));
    const canvas = createCanvas(canvasWidth, canvasHeight);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);
    await page.render({ canvasContext: ctx, viewport }).promise;

    const pageWidthPt = viewport.width / CROP_SCALE;
    const pageHeightPt = viewport.height / CROP_SCALE;
    let attached = 0;
    for (const region of targets) {
      const rect = regionToPixelRect(region.bbox, {
        scale: CROP_SCALE,
        canvasWidth,
        canvasHeight,
        pageWidthPt,
        pageHeightPt,
      });
      if (!rect) continue; // 出页/退化：降级占位
      const cropCanvas = createCanvas(rect.w, rect.h);
      cropCanvas.getContext('2d').drawImage(canvas, rect.sx, rect.sy, rect.w, rect.h, 0, 0, rect.w, rect.h);
      const uri = `data:image/png;base64,${cropCanvas.toBuffer('image/png').toString('base64')}`;
      region.crop = { uri, mimeType: 'image/png', scale: CROP_SCALE };
      attached += 1;
    }
    page.cleanup();
    return attached > 0;
  } finally {
    await doc.destroy().catch(() => {});
  }
}

/** 解析任务入口：尽力而为——失败仅记日志（阅读器按占位降级），不阻断解析落盘。 */
export async function attachRegionCropsSafe({ pageBytes, layout, blocks }, onError = () => {}) {
  try {
    return await withTimeout(
      attachRegionCrops({ pageBytes, layout, blocks }),
      RENDER_TIMEOUT_MS,
      'region crop generation',
    );
  } catch (err) {
    onError(err);
    return false;
  }
}
