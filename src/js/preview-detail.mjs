import { cappedRasterScale, previewPixelRatio, renderPdfPreviewRegion } from "./pdf-preview.mjs";
import { drawAnnotationsOnCanvas } from "./annotations.mjs";

const settleDelayMs = 100;
const panMargin = 96;

function visibleRegion(page, stage) {
  const x = Math.max(0, stage.left - page.left);
  const y = Math.max(0, stage.top - page.top);
  const right = Math.min(page.width, stage.right - page.left);
  const bottom = Math.min(page.height, stage.bottom - page.top);
  return right > x && bottom > y ? { x, y, right, bottom } : null;
}

function withPanMargin(visible, page) {
  const x = Math.max(0, Math.floor(visible.x - panMargin));
  const y = Math.max(0, Math.floor(visible.y - panMargin));
  return {
    x, y,
    width: Math.min(page.width, Math.ceil(visible.right + panMargin)) - x,
    height: Math.min(page.height, Math.ceil(visible.bottom + panMargin)) - y,
  };
}

function covers(draw, bounds, ratio, visible) {
  if (!draw || draw.pageWidth !== bounds.width || draw.pageHeight !== bounds.height || draw.requestedRatio !== ratio) return false;
  const { x, y, width, height } = draw.region;
  return x <= visible.x && y <= visible.y && x + width >= visible.right && y + height >= visible.bottom;
}

function releaseCanvas(canvas) {
  canvas.remove();
  canvas.width = canvas.height = 0;
}

function resetPage(page) {
  const pending = page.pending;
  page.pending = null;
  pending?.task.cancel();
  if (page.displayed) releaseCanvas(page.displayed.canvas);
  page.displayed = null;
}

// 用紙全体の画像を下に残し、画面内で画素が足りない部分だけを高精細に描く。
export function createPreviewDetail(stage, canRefine) {
  let pages = [];
  let timer;

  function clear() {
    clearTimeout(timer);
    pages.forEach(resetPage);
    pages = [];
  }

  function detach() {
    for (const page of pages) {
      if (!page.displayed) continue;
      page.displayed.canvas.remove();
      page.entry.detail = page.displayed;
      page.displayed = null;
    }
    clear();
  }

  function setPages(layers) {
    clear();
    pages = layers.map(layer => {
      const displayed = layer.entry.detail ?? null;
      if (displayed) {
        layer.entry.detail = null;
        layer.layer.append(displayed.canvas);
      }
      return { ...layer, pending: null, displayed };
    });
  }

  async function refinePage(page, stageBounds, requestedRatio) {
    const bounds = page.element.getBoundingClientRect();
    const visible = visibleRegion(bounds, stageBounds);
    const baseRatio = page.entry.ratio * page.entry.viewport.width / bounds.width;
    if (!visible || baseRatio >= requestedRatio * 0.98) {
      resetPage(page);
      return;
    }
    if (covers(page.pending, bounds, requestedRatio, visible)) return;
    if (page.pending) {
      const obsolete = page.pending;
      page.pending = null;
      obsolete.task.cancel();
    }
    if (covers(page.displayed, bounds, requestedRatio, visible)) return;

    const region = withPanMargin(visible, bounds);
    const ratio = cappedRasterScale(region, requestedRatio);
    if (ratio <= baseRatio) return;
    let draw;
    try {
      const raster = renderPdfPreviewRegion(page.entry, bounds.width, region, ratio);
      const { canvas } = raster;
      draw = { ...raster, region, requestedRatio, pageWidth: bounds.width, pageHeight: bounds.height };
      page.pending = draw;
      await draw.task.promise;
      if (page.pending !== draw) return;
      if (page.annotations?.length) drawAnnotationsOnCanvas(canvas, draw.viewport, page.annotations);
      canvas.className = "preview-detail";
      canvas.style.left = region.x / bounds.width * 100 + "%";
      canvas.style.top = region.y / bounds.height * 100 + "%";
      canvas.style.width = region.width / bounds.width * 100 + "%";
      canvas.style.height = region.height / bounds.height * 100 + "%";
      page.layer.append(canvas);
      if (page.displayed) releaseCanvas(page.displayed.canvas);
      page.displayed = draw;
    } catch (error) {
      if (error.name !== "RenderingCancelledException") console.warn(error);
    } finally {
      if (draw && page.pending === draw) page.pending = null;
      if (draw && page.displayed !== draw) releaseCanvas(draw.canvas);
    }
  }

  function refine() {
    if (!canRefine()) return;
    const box = stage.getBoundingClientRect();
    const left = box.left + stage.clientLeft;
    const top = box.top + stage.clientTop;
    const bounds = { left, top, right: left + stage.clientWidth, bottom: top + stage.clientHeight };
    const ratio = previewPixelRatio();
    for (const page of pages) refinePage(page, bounds, ratio);
  }

  function schedule() {
    if (!pages.length) return;
    clearTimeout(timer);
    timer = setTimeout(refine, settleDelayMs);
  }

  return { clear, detach, setPages, schedule, refine };
}

// 入力は用紙全体で受け取り、描画だけを表示範囲に切り出す。
export function layoutAnnotationRegion(stage, surface, viewport, marks, highlights) {
  const bounds = surface.getBoundingClientRect();
  const box = stage.getBoundingClientRect();
  const visible = visibleRegion(bounds, box);
  if (!visible) return null;
  const region = withPanMargin(visible, bounds);
  const ratio = cappedRasterScale(region, previewPixelRatio());
  const width = Math.ceil(region.width * ratio);
  const height = Math.ceil(region.height * ratio);
  if (marks.width !== width) marks.width = width;
  if (marks.height !== height) marks.height = height;
  for (const canvas of [marks, highlights]) {
    canvas.style.left = region.x / bounds.width * 100 + "%";
    canvas.style.top = region.y / bounds.height * 100 + "%";
    canvas.style.width = region.width / bounds.width * 100 + "%";
    canvas.style.height = region.height / bounds.height * 100 + "%";
  }
  const sx = bounds.width / viewport.width;
  const sy = bounds.height / viewport.height;
  const [a, b, c, d, e, f] = viewport.transform;
  return { width: region.width, height: region.height,
    transform: [a * sx, b * sy, c * sx, d * sy, e * sx - region.x, f * sy - region.y] };
}
