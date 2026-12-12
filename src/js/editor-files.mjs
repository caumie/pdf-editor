import { openSourcePdf } from "./pdf-preview.mjs";
import { loadLibraries } from "./libraries.mjs";
import { ExportSourceError, createPdfExporter } from "./pdf-export.mjs";
import { createExportPlan, createExportRunner, exportsWholeDocumentAsPdf } from "./export-job.mjs";
import { imageFormatForType, sourceImageFormat } from "./image-import.mjs";
import { readSourcePdfProperties, validatePdfOutputSettings } from "./pdf-properties.mjs";
import { openExternalAnnotationRenderer } from "./external-annotations.mjs";
import { duplicatePdfFormWarning, unsupportedPdfWarning } from "./pdf-feature-policy.mjs";
import { ImageExportError } from "./image-export.mjs";

export function createEditorFiles({
  addDroppedStamp,
  stampDropTarget,
  annotationEditor,
  commitDocumentRevision,
  documentHistory,
  documentPropertiesUi,
  downloadPanel,
  interaction,
  pageView,
  previewPageIds,
  showStatus,
  ui,
  unsavedChanges,
  updateControls,
  workspace,
  workspaceAvailable,
}) {
  let pdfjs;
  let pdfExporter;
  let runExport;

  async function openPdfForImport(file) {
    let password = "";
    let retry = false;
    while (true) {
      try { return await openSourcePdf(pdfjs, file, password); }
      catch (error) {
        if (error.name !== "PasswordException") throw error;
        const dialog = ui["source-password-dialog"];
        ui["source-password-message"].textContent = file.name + (retry ? "：パスワードが違います。再入力してください。" : " を開くためのパスワードを入力してください。");
        ui["source-password"].value = "";
        dialog.returnValue = "";
        const response = new Promise(resolve => dialog.addEventListener("close", () => {
          resolve(dialog.returnValue === "open" ? ui["source-password"].value : null);
          ui["source-password"].value = "";
        }, { once: true }));
        dialog.showModal();
        ui["source-password"].focus();
        password = await response;
        if (password === null) return null;
        retry = true;
      }
    }
  }

  async function initialize() {
    try {
      const libraries = await loadLibraries();
      pdfjs = libraries.pdfjs;
      pdfExporter = createPdfExporter(libraries.pdfLib);
      documentPropertiesUi.setOutputVersions(await pdfExporter.outputVersionLabels());
      runExport = createExportRunner(pdfExporter, libraries.fflate);
      workspace.ready = true;
    } catch (error) {
      console.error(error);
      showStatus("PDF編集機能を起動できませんでした。", { error: true });
    } finally {
      updateControls();
    }
  }

  async function runWorkspaceJob(job, { reading = false } = {}) {
    const label = reading ? ui["add-files-label"] : null;
    const count = reading ? ui["page-import-count"] : null;
    const filename = reading ? ui["page-import-filename"] : null;
    const reportFile = reading ? (file, index, total) => {
      count.textContent = "読み込み中 " + (index + 1) + "/" + total + "件";
      filename.textContent = filename.title = file.name;
    } : undefined;
    if (label) label.textContent = "読み込み中…";
    workspace.busy = true;
    updateControls();
    try {
      await job(reportFile);
    } finally {
      if (label) label.textContent = "ファイルを追加";
      if (reading) {
        count.textContent = "";
        filename.textContent = filename.title = "";
      }
      workspace.busy = false;
      updateControls();
    }
  }

  async function importDocumentFiles(files) {
    if (!workspaceAvailable() || !files.length) return;
    const firstImport = workspace.sourcePdfs.size === 0 && !documentHistory.pages.length;
    await runWorkspaceJob(async reportFile => {
      const added = [];
      const errors = [];
      const warnings = [];
      const skipped = [];
      for (const [index, file] of files.entries()) {
        reportFile(file, index, files.length);
        const format = sourceImageFormat(file);
        let source;
        try {
          if (format) {
            const { pdfFile, image } = await pdfExporter.convertImage(file, format);
            source = { ...await openSourcePdf(pdfjs, pdfFile), file, pdfFile, image };
          } else {
            source = await openPdfForImport(file);
            if (!source) {
              skipped.push(file.name + " — パスワード入力をキャンセルしました。");
              continue;
            }
          }
          // PDF.jsの文書情報取得と、編集用の注釈復元は互いに独立している。
          const properties = readSourcePdfProperties(source.reader);
          const sourcePdfId = workspace.nextSourcePdfId++;
          if (!source.image) {
            try {
              const imported = await pdfExporter.readSourceForEditing(file, source.reader, async (bytes, inkPreviews) => {
                source.externalRenderer = await openExternalAnnotationRenderer(pdfjs, bytes, sourcePdfId, inkPreviews);
              }, source.password);
              source.restoredAnnotations = imported.annotations;
              source.formFieldPages = imported.formFieldPages;
              const warning = unsupportedPdfWarning(file.name, imported.unsupportedFeatures);
              if (warning) warnings.push(warning);
            } catch (error) {
              console.warn("編集用の注釈情報を復元できませんでした。", error);
              errors.push(file.name + " — 書き込み情報を読み込めなかったため、注釈を編集できません。PDFの表示は続行します。");
            }
          }
          source.properties = await properties;
          const sourcePages = [];
          for (let sourceIndex = 0; sourceIndex < source.reader.numPages; sourceIndex++) {
            const annotations = (source.restoredAnnotations?.get(sourceIndex) ?? [])
              .map(({ annotation }) => ({ ...annotation, id: annotationEditor.nextId++,
                ...(annotation.appearancePageIndex !== undefined
                  ? { appearanceKey: sourcePdfId + ":" + (annotation.externalRefId ?? annotation.sourceAnnotationRef) } : {}) }));
            sourcePages.push({ id: sourcePdfId + ":" + sourceIndex, sourcePdfId, sourceIndex, addedRotation: 0, annotations });
          }
          documentPropertiesUi.initializeSource(source);
          workspace.sourcePdfs.set(sourcePdfId, source);
          for (const page of sourcePages) added.push(page);
        } catch (error) {
          if (source) releaseSourcePdf(source);
          const reason = format ? format + "画像として開けませんでした。"
            : error.name === "PasswordException" ? "パスワードで保護されています。" : "PDFとして開けませんでした。";
          errors.push(file.name + " — " + reason);
          console.warn(error);
        }
      }
      if (added.length) {
        interaction.shortcutScope = "pages";
        const pages = [...documentHistory.pages, ...added];
        const duplicateWarning = duplicatePdfFormWarning(pages, workspace.sourcePdfs, new Set(added.map(page => page.sourcePdfId)));
        if (duplicateWarning) warnings.unshift(duplicateWarning);
        commitDocumentRevision(pages, {
          selectedPageIds: new Set(previewPageIds(documentHistory.pages.length, pages)),
          previewPageId: added[0].id,
        });
        if (firstImport && workspace.sourcePdfs.size === 1 && !workspace.sourcePdfs.get(added[0].sourcePdfId).image) {
          unsavedChanges.markSaved();
        }
      }
      const notice = [...errors, ...warnings, ...skipped].join("\n\n");
      if (notice) showStatus(notice, { error: errors.length > 0 });
    }, { reading: true });
  }

  function releaseUnusedSourcePdfs() {
    // 今の一覧から消えてもUndoで復活する。履歴からも参照されなくなるまでは元PDFを破棄しない。
    const referenced = documentHistory.sourceIds();
    for (const [id, source] of workspace.sourcePdfs) {
      if (referenced.has(id)) continue;
      workspace.sourcePdfs.delete(id);
      releaseSourcePdf(source);
    }
  }

  function releaseSourcePdf(source) {
    source.externalRenderer?.destroy().catch(console.warn);
    source.loadingTask.destroy().catch(console.warn);
  }

  function loadSourcePage(page) {
    return workspace.sourcePdfs.get(page.sourcePdfId).reader.getPage(page.sourceIndex + 1);
  }

  async function downloadExport(event) {
    event.preventDefault();
    if (!workspaceAvailable()) return;
    const options = downloadPanel.options();
    if (options.extension === "pdf") {
      try { validatePdfOutputSettings(options.pdfSettings); }
      catch (error) { showStatus(error.message, { error: true }); return; }
    }
    const plan = createExportPlan(documentHistory.pages, pageView.selectedPageIds, workspace.sourcePdfs, options);
    if (!plan.pages.length) return;
    const restoreFocus = !ui["export-form"].hidden;
    downloadPanel.setOpen(false);
    await runWorkspaceJob(async () => {
      const signal = downloadPanel.setProgress(true);
      try {
        if (!downloadPanel.reuse(plan)) {
          await waitForExportPaint();
          await runExport(plan, {
            signal, report: downloadPanel.reportProgress,
            download: (blob, filename) => downloadPanel.save(plan, blob, filename),
          });
        }
        if (exportsWholeDocumentAsPdf(plan, documentHistory.pages)) unsavedChanges.markSaved();
        const duplicateWarning = plan.extension === "pdf" && plan.layout === "combined"
          ? duplicatePdfFormWarning(plan.pages, plan.sources) : "";
        if (duplicateWarning) showStatus(duplicateWarning);
      } catch (error) {
        if (error.name === "AbortError") showStatus(error.message);
        else showExportError(error);
      } finally {
        downloadPanel.setProgress(false);
      }
    });
    if (restoreFocus) ui["export-menu-toggle"].focus();
  }

  function waitForExportPaint() {
    return new Promise(resolve => {
      // PDFの処理を始める前に一度描画する。バックグラウンドではタイマーで続行する。
      const frame = requestAnimationFrame(() => setTimeout(finish, 0));
      const fallback = setTimeout(finish, 100);
      function finish() {
        cancelAnimationFrame(frame);
        clearTimeout(fallback);
        resolve();
      }
    });
  }

  function showExportError(error) {
    const detail = error instanceof ExportSourceError || error instanceof ImageExportError
      ? "\n" + error.message : "";
    showStatus("書き出しに失敗しました。" + detail + "\n編集内容は画面に残っています。", { error: true });
    console.error(error);
  }

  function bindFileDrop() {
    const list = ui["page-area"];
    let marked = null;

    function mark(element) {
      if (marked === element) return;
      marked?.classList.remove("file-drop-active");
      marked = element;
      marked?.classList.add("file-drop-active");
    }

    function fileItems(transfer) {
      return Array.from(transfer.items ?? []).filter(item => item.kind === "file");
    }

    function isFileDrag(transfer, items = fileItems(transfer)) {
      return items.length > 0 || transfer.files?.length > 0 || Array.from(transfer.types ?? []).includes("Files");
    }

    function isPdfType(type) {
      return type === "application/pdf" || type === "com.adobe.pdf";
    }

    function isPdf(file) {
      return isPdfType(file.type.toLowerCase()) || /\.pdf$/i.test(file.name);
    }

    function possibleImageType(type) {
      return !type || type === "application/octet-stream" || type === "public.image" || type.startsWith("dyn.")
        || Boolean(imageFormatForType(type));
    }

    function hover(event) {
      const transfer = event.dataTransfer;
      if (!transfer) return;
      const items = fileItems(transfer);
      if (!isFileDrag(transfer, items)) return;
      event.preventDefault();
      const onList = event.target instanceof Node && ui["pages-panel"].contains(event.target);
      // 種別が不明な場合は仮受付し、ドロップ後に確かめる。
      const types = items.map(item => item.type.toLowerCase());
      const possiblePages = !types.length || types.some(type => isPdfType(type) || possibleImageType(type));
      const possibleStamp = types.length <= 1 && types.every(possibleImageType);
      let target = null;
      if (workspaceAvailable()) {
        if (onList && possiblePages) target = list;
        else if (!onList && possibleStamp && stampDropTarget(event)) target = ui["preview-stage"];
      }
      mark(target);
      transfer.dropEffect = target ? "copy" : "none";
    }

    window.addEventListener("dragenter", hover);
    window.addEventListener("dragover", hover);
    window.addEventListener("dragleave", event => {
      if (event.dataTransfer && isFileDrag(event.dataTransfer) && !event.relatedTarget) mark(null);
    });
    window.addEventListener("drop", async event => {
      if (!event.dataTransfer || !isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      mark(null);
      if (!workspaceAvailable()) return;
      const files = Array.from(event.dataTransfer.files);
      if (event.target instanceof Node && ui["pages-panel"].contains(event.target)) {
        const documents = files.filter(file => sourceImageFormat(file) || isPdf(file));
        if (!documents.length) return;
        await importDocumentFiles(documents);
        list.focus({ preventScroll: true });
      } else if (files.length === 1 && !isPdf(files[0])) {
        const target = stampDropTarget(event);
        if (target) await addDroppedStamp(files[0], target);
      }
    });
  }

  function createTextLayer(options) {
    return new pdfjs.TextLayer(options);
  }

  return {
    createTextLayer,
    initialize,
    importDocumentFiles,
    releaseUnusedSourcePdfs,
    loadSourcePage,
    bindFileDrop,
    downloadExport,
  };
}
