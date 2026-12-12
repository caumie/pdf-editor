import { retainExternalRasters } from "./annotations.mjs";
import { ExportSourceError } from "./pdf-export.mjs";
import { exportPageImage, imageExportViewport, ImageExportError } from "./image-export.mjs";

function cleanExportStem(value) {
  const stem = value.trim()
    .replace(/\.(pdf|zip|jpe?g|png)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  // 拡張子やページ番号を付けても、一般的なファイル名の長さ上限に収める。
  const encoder = new TextEncoder();
  let result = "";
  let bytes = 0;
  for (const char of stem) {
    bytes += encoder.encode(char).length;
    if (bytes > 224) break;
    result += char;
  }
  return result.trimEnd();
}

export function defaultExportName(pages, sources) {
  const ids = [...new Set(pages.map(page => page.sourcePdfId))].sort((a, b) => a - b);
  const stem = cleanExportStem(sources.get(ids[0])?.file.name ?? "") || "編集済み";
  return stem + (ids.length > 1 ? "+" + (ids.length - 1) : "") + "_edit";
}

export function exportTargetPages(pages, selectedIds, selectionOnly) {
  return selectionOnly ? pages.filter(page => selectedIds.has(page.id)) : pages;
}

export function createExportPlan(pages, selectedIds, sources, options) {
  const output = [...exportTargetPages(pages, selectedIds, options.selectionOnly)];
  const inputs = new Map(output.map(page => [page.sourcePdfId, sources.get(page.sourcePdfId)]));
  return {
    pages: output,
    sources: inputs,
    name: cleanExportStem(options.customName) || defaultExportName(output, sources),
    extension: options.extension,
    layout: options.extension === "pdf" && options.layout === "combined" ? "combined" : "zip",
    dpi: options.imageDpi,
    jpegQuality: options.jpegQuality,
    pdfSettings: options.pdfSettings ? structuredClone(options.pdfSettings) : undefined,
  };
}

function exportResultFilename(plan) {
  return plan.name + (plan.layout === "zip" ? ".zip" : ".pdf");
}

function samePages(a, b) {
  return a.length === b.length && a.every((page, index) => page === b[index]);
}

export function exportsWholeDocumentAsPdf(plan, pages) {
  return plan.extension === "pdf" && plan.layout === "combined" && samePages(plan.pages, pages);
}

export function sameExportPlan(previous, next) {
  if (previous.name !== next.name || previous.layout !== next.layout || previous.extension !== next.extension
      || previous.sources.size !== next.sources.size) return false;
  if (next.extension === "pdf" ? JSON.stringify(previous.pdfSettings) !== JSON.stringify(next.pdfSettings)
    : previous.dpi !== next.dpi) return false;
  if (next.extension === "jpg" && previous.jpegQuality !== next.jpegQuality) return false;
  return samePages(previous.pages, next.pages)
    && [...previous.sources].every(([id, source]) => next.sources.get(id) === source);
}

function exportPageName({ name, pages, extension }, index) {
  const digits = Math.max(2, String(pages.length).length);
  const number = String(index + 1).padStart(digits, "0");
  return name + "_" + number + "." + extension;
}

async function createPageArchive(fflate, plan, createFile, report, signal) {
  // fflate の通常ZIPの範囲内で出力する。巨大な結果を最後に再コピーしない。
  const parts = [];
  let totalBytes = 0;
  const archive = new fflate.Zip((error, chunk) => {
    if (error) throw error;
    totalBytes += chunk.length;
    if (totalBytes >= 0xffffffff) {
      throw new ExportSourceError("ZIPが4 GiBに達しました。対象ページを分けてください。");
    }
    if (chunk.length) parts.push(new Blob([chunk]));
  });
  for (const [index, page] of plan.pages.entries()) {
    signal?.throwIfAborted();
    report("ZIPを作成中 " + (index + 1) + " / " + plan.pages.length);
    let blob;
    try {
      blob = await createFile([page]);
    } catch (error) {
      const detail = error instanceof ImageExportError || error instanceof ExportSourceError ? "\n" + error.message : "";
      throw new ExportSourceError("「" + exportPageName(plan, index) + "」を作成できませんでした。" + detail, { cause: error });
    }
    signal?.throwIfAborted();
    // PDF、JPEG、PNGはZIPにそのまま格納する。
    const entry = new fflate.ZipPassThrough(exportPageName(plan, index));
    archive.add(entry);
    // 画像やPDFが大きくても、作業用の配列は一度に1 MiBまでにする。
    const blockSize = 1024 * 1024;
    for (let offset = 0; offset < blob.size; offset += blockSize) {
      const block = await blob.slice(offset, offset + blockSize).arrayBuffer();
      signal?.throwIfAborted();
      entry.push(new Uint8Array(block), offset + blockSize >= blob.size);
    }
    if (!blob.size) entry.push(new Uint8Array(), true);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  signal?.throwIfAborted();
  archive.end();
  return new Blob(parts, { type: "application/zip" });
}

// 最後の大判ページで失敗する前に、対象全体の寸法を調べる。描画用Canvasは作らない。
async function checkImagePages(plan, report, signal) {
  const checked = new Map();
  for (const [index, page] of plan.pages.entries()) {
    signal?.throwIfAborted();
    if (index % 32 === 0) {
      report("画像サイズを確認中 " + (index + 1) + " / " + plan.pages.length);
      if (index) await new Promise(resolve => setTimeout(resolve, 0));
    }
    try {
      const source = plan.sources.get(page.sourcePdfId);
      const sourcePage = await source.reader.getPage(page.sourceIndex + 1);
      imageExportViewport(sourcePage, page, plan.dpi);
      checked.set(page, sourcePage);
    } catch (error) {
      const detail = error instanceof ImageExportError ? error.message : "ページの寸法を取得できませんでした。";
      throw new ImageExportError("書き出し対象の" + (index + 1) + "ページ目。 " + detail, { cause: error });
    }
  }
  return checked;
}

export function createExportRunner(pdfExporter, fflate) {
  return async function runExportPlan(plan, output) {
    const { pages, sources, layout, extension, dpi } = plan;
    const report = output.report ?? (() => {});
    const { signal } = output;
    signal?.throwIfAborted();
    const image = extension !== "pdf";
    if (layout === "zip" && pages.length >= 0xffff) {
      throw new ExportSourceError("ZIPのファイル数が上限に達します。対象ページを分けてください。");
    }
    const imagePages = image ? await checkImagePages(plan, report, signal) : null;
    const inputPdfs = image ? null : await pdfExporter.loadExportSourcePdfs(sources);
    signal?.throwIfAborted();
    let lastYield = performance.now();
    async function onPage(index) {
      report("PDFを作成中 " + (index + 1) + " / " + pages.length);
      // 同期処理が続く文書でも、描画と中断の操作を受け付ける。
      if (performance.now() - lastYield >= 40) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      signal?.throwIfAborted();
    }
    const createFile = image
      ? async ([page]) => {
        const source = sources.get(page.sourcePdfId);
        const release = retainExternalRasters(page.annotations);
        try {
          await source.externalRenderer?.prepare(page.annotations, dpi / 72);
          const sourcePage = imagePages.get(page);
          return await exportPageImage(sourcePage, page, plan);
        } finally {
          release();
        }
      }
      : async outputPages => {
        const bytes = await pdfExporter.assembleOutputPdf(outputPages, inputPdfs, plan.pdfSettings,
          layout === "combined" ? onPage : undefined);
        return new Blob([bytes], { type: "application/pdf" });
      };

    const blob = layout === "zip"
      ? await createPageArchive(fflate, plan, createFile, report, signal)
      : await createFile(pages);
    signal?.throwIfAborted();
    if (signal && layout === "combined") {
      // 最終ページの処理中に受け付けた中断も、ダウンロード前に反映する。
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    output.download(blob, exportResultFilename(plan));
  };
}
