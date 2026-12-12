import { defaultExportName, exportTargetPages, sameExportPlan } from "./export-job.mjs";

export function isSelectionOnly(ui) {
  return ui["export-scope"].value === "selected";
}

// ダウンロード欄の表示と、前回の書き出し設定・ファイルを保持する。
// ページ・選択・元PDFは、必要なときに呼び出し元から読み取る。
export function createDownloadPanel(ui, properties, context, onSubmit) {
  let pdfLayout = "combined";
  const form = ui["export-form"];
  const quality = ui["jpeg-quality"];
  const dpi = ui["image-dpi"];
  const customDpi = ui["custom-dpi"];
  let latestDownload = null;

  function options() {
    const extension = ui["export-format"].value;
    return {
      extension, layout: extension === "pdf" ? pdfLayout : "zip",
      selectionOnly: isSelectionOnly(ui),
      customName: ui["output-name"].value,
      imageDpi: Number(dpi.value === "custom" ? customDpi.value : dpi.value),
      jpegQuality: Number(quality.value),
      pdfSettings: properties.settings(),
    };
  }

  function update() {
    const { pages, selectedIds, sources, available } = context();
    const disabled = !available || !pages.length;
    const { extension, layout, selectionOnly, imageDpi } = options();
    const image = extension !== "pdf";
    const jpeg = extension === "jpg";
    const layoutInput = ui["export-layout"];
    layoutInput.options[0].disabled = layoutInput.options[0].hidden = image;
    layoutInput.value = layout;
    ui["export-menu-toggle"].disabled = disabled;
    for (const id of ["output-name", "export-format", "export-scope", "export-layout"]) ui[id].disabled = disabled;
    dpi.disabled = disabled || !image;
    dpi.hidden = ui["image-dpi-label"].hidden = !image;
    const custom = image && dpi.value === "custom";
    customDpi.hidden = ui["custom-dpi-label"].hidden = !custom;
    customDpi.disabled = disabled || !custom;
    // JFIFの密度欄は16ビット、PNGのpHYsは1メートルあたりの画素数を32ビットで格納する。
    customDpi.max = String(jpeg ? 0xffff : Math.floor(0xffffffff * 0.0254));
    quality.disabled = disabled || !jpeg;
    ui["jpeg-quality-field"].hidden = ui["jpeg-quality-label"].hidden = !jpeg;
    const targets = exportTargetPages(pages, selectedIds, selectionOnly);
    const count = targets.length;
    // 描画負荷の目安。300 DPIの32ページ相当で案内し、出力は制限しない。
    const large = image ? count * (imageDpi / 300) ** 2 >= 32 : layout === "zip" && count >= 100;
    ui["export-size-notice"].hidden = !large;
    ui["export-size-notice"].textContent = large
      ? "メモリを多く使う可能性があります。" + (image
        ? "対象ページを分けるか、解像度を下げると負荷を減らせます。"
        : "対象ページを分けると負荷を減らせます。")
      : "";
    const exportCount = "書き出し対象 " + count + "ページ";
    const exportMenuCount = ui["export-menu-count"];
    if (exportMenuCount.textContent !== exportCount) exportMenuCount.textContent = exportCount;
    ui["output-name"].placeholder = defaultExportName(targets, sources) + "." + (layout === "zip" ? "zip" : extension);
    ui["export-submit"].disabled = disabled || !count;
    properties.update();
  }

  function setOpen(open, restoreFocus = false) {
    form.hidden = !open;
    ui["export-menu-toggle"].setAttribute("aria-expanded", String(open));
    if (open) { properties.update(); ui["export-scope"].focus(); }
    else if (restoreFocus) ui["export-menu-toggle"].focus();
  }

  let controller;
  ui["export-cancel"].addEventListener("click", () => {
    if (!controller) return;
    controller.abort(new DOMException("書き出しを中断しました。編集内容は残っています。", "AbortError"));
    ui["export-cancel"].disabled = true;
    ui["export-progress-text"].textContent = "中断しています…";
  });

  function reportProgress(message) {
    if (!controller?.signal.aborted) ui["export-progress-text"].textContent = message;
  }

  function setProgress(active) {
    controller = active ? new AbortController() : null;
    ui["export-progress"].hidden = !active;
    ui["export-cancel"].disabled = !active;
    reportProgress(active ? "準備中…" : "");
    ui["export-spinner"].hidden = !active;
    ui["export-menu-arrow"].hidden = active;
    ui["export-menu-label"].textContent = active ? "書き出し中…" : "ダウンロード";
    return controller?.signal;
  }

  function clearDownload() {
    if (latestDownload) URL.revokeObjectURL(latestDownload.url);
    latestDownload = null;
  }

  function save(plan, blob, filename) {
    const url = URL.createObjectURL(blob);
    clearDownload();
    latestDownload = { plan, url, filename };
    clickDownload();
  }

  function reuse(plan) {
    if (!latestDownload) return false;
    if (!sameExportPlan(latestDownload.plan, plan)) {
      // 次の生成中に前回のファイルと原稿を保持し続けない。
      clearDownload();
      return false;
    }
    clickDownload();
    return true;
  }

  function clickDownload() {
    const link = document.createElement("a");
    link.href = latestDownload.url;
    link.download = latestDownload.filename;
    link.hidden = true;
    document.body.append(link);
    // 伝播先での preventDefault も確認する。保存先での完了までは取得できない。
    let click;
    link.addEventListener("click", event => { click = event; }, { once: true });
    try {
      link.click();
      if (!click || click.defaultPrevented) {
        throw new DOMException("ダウンロードが取り消されました。同じ設定で再試行できます。", "AbortError");
      }
    } finally {
      link.remove();
    }
  }

  function reset() {
    clearDownload();
    setOpen(false);
    ui["output-name"].value = "";
    ui["export-scope"].value = "all";
    ui["export-format"].value = "pdf";
    ui["export-layout"].value = pdfLayout = "combined";
    dpi.value = "150";
    customDpi.value = "300";
    quality.value = quality.defaultValue;
    updateQualityLabel();
  }

  function updateQualityLabel() {
    const label = quality.value + "%";
    ui["jpeg-quality-value"].textContent = label;
    quality.setAttribute("aria-valuetext", label);
  }

  customDpi.addEventListener("input", update);
  quality.addEventListener("input", updateQualityLabel);
  ui["export-menu-toggle"].addEventListener("click", () => setOpen(form.hidden, true));
  form.addEventListener("change", event => {
    if (event.target === ui["export-layout"] && ui["export-format"].value === "pdf") pdfLayout = event.target.value;
    update();
  });
  form.addEventListener("submit", onSubmit);
  function closeOutside(event) {
    if (!form.hidden && !ui["header-output"].contains(event.target)) setOpen(false);
  }
  document.addEventListener("pointerdown", closeOutside);
  document.addEventListener("focusin", closeOutside);
  return { options, update, setOpen, setProgress, reportProgress, reuse, save, reset };
}
