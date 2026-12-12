import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createCanvas, DOMMatrix, ImageData, Path2D } from "@napi-rs/canvas";
import { createPdfExporter } from "../../src/js/pdf-export.mjs";
import { createExternalAnnotationCodec, openExternalAnnotationRenderer } from "../../src/js/external-annotations.mjs";
import { createPdfAnnotationCodec, makeAnnotationName } from "../../src/js/pdf-annotations.mjs";
import { drawAnnotationsOnCanvas, annotationBounds, annotationHandles, lineArrowPoints, translateAnnotation, resizeExternalAnnotation } from "../../src/js/annotations.mjs";

const require = createRequire(import.meta.url);
const lib = require("../../src/vendor/cantoo-pdf-lib/pdf-lib.min.js");
const { PDFDocument, PDFName, PDFNumber, PDFString, PDFDict } = lib;
const name = PDFName.of;

async function fixture() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([320, 420]);
  page.drawText("Keep page content", { x: 20, y: 395 });
  const appearance = doc.context.register(doc.context.flateStream("0 0 1 RG 3 w 0 0 m 100 30 l S", {
    Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 30], Resources: {},
  }));
  const annotation = doc.context.obj({
    Type: "Annot", Subtype: "Line", Rect: [18, 28, 122, 62], L: [20, 30, 120, 60], F: 4,
    NM: PDFString.of("Acrobat-line-1"), T: PDFString.of("Reviewer"),
    Contents: PDFString.of("Original comment"), C: [0, 0, 1], BS: { W: 3, S: "D", D: [3, 2] },
    LE: ["None", "ClosedArrow"], AP: { N: appearance },
  });
  const ref = doc.context.register(annotation);
  page.node.addAnnot(ref);
  const popup = doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Popup", Rect: [140, 40, 260, 180], Parent: ref }));
  annotation.set(name("Popup"), popup);
  page.node.addAnnot(popup);
  return { doc, page, annotation, ref };
}

function reader(numPages = 1) {
  return { numPages, annotationStorage: { setValue() {} } };
}

test("外部の注釈は元の表示・コメント属性を保持して移動し、往復後も移動量を重ねない", async () => {
  const { doc } = await fixture();
  const file = new Blob([await doc.save()]);
  const exporter = createPdfExporter(lib);
  const restored = (await exporter.readSourceForEditing(file, reader())).annotations;
  const entry = restored.get(0)[0];
  assert.equal(entry.annotation.kind, "external");
  assert.equal(entry.annotation.subtype, "Line");
  const moved = translateAnnotation(entry.annotation, 25, -10);
  const sources = await exporter.loadExportSourcePdfs(new Map([[1, { file, reader: reader(), restoredAnnotations: restored }]]));
  const pages = [{ id: "1:0", sourcePdfId: 1, sourceIndex: 0, addedRotation: 90, annotations: [moved] }];
  const bytes = await exporter.assembleOutputPdf(pages, sources);
  const reopened = await PDFDocument.load(bytes);
  const out = reopened.getPage(0);
  const native = out.node.Annots().lookup(0, PDFDict);
  assert.deepEqual(native.lookup(name("L")).asArray().map(value => value.asNumber()), [45, 20, 145, 50]);
  assert.equal(native.lookup(name("NM")).decodeText(), "Acrobat-line-1");
  assert.equal(native.lookup(name("Contents")).decodeText(), "Original comment");
  assert.equal(native.lookup(name("T")).decodeText(), "Reviewer");
  assert.equal(native.lookup(name("F")).asNumber(), 4);
  assert.deepEqual([...native.lookup(name("AP")).lookup(name("N")).getContents()],
    [...(await PDFDocument.load(await file.arrayBuffer())).getPage(0).node.Annots().lookup(0).lookup(name("AP")).lookup(name("N")).getContents()]);
  assert.equal(out.getRotation().angle, 90);
  const secondFile = new Blob([bytes]);
  const secondRestored = (await exporter.readSourceForEditing(secondFile, reader())).annotations;
  assert.equal(secondRestored.get(0)[0].annotation.offsetX, 0);
  assert.deepEqual(secondRestored.get(0)[0].annotation.rect, moved.rect);
  const secondInputs = await exporter.loadExportSourcePdfs(new Map([[1, { file: secondFile, reader: reader(), restoredAnnotations: secondRestored }]]));
  const second = await PDFDocument.load(await exporter.assembleOutputPdf([
    { ...pages[0], addedRotation: 0, annotations: [secondRestored.get(0)[0].annotation] },
  ], secondInputs));
  assert.deepEqual(second.getPage(0).node.Annots().lookup(0).lookup(name("L")).asArray().map(value => value.asNumber()), [45, 20, 145, 50]);
  const deleted = await PDFDocument.load(await exporter.assembleOutputPdf([{ ...pages[0], annotations: [] }], sources));
  assert.equal(deleted.getPage(0).node.Annots().size(), 0);
});

test("ReadOnly・Locked・LockedContentsは選択可能なロックとして復元し、非表示は除外する", async () => {
  const { doc, annotation } = await fixture();
  const exporter = createPdfExporter(lib);
  for (const flag of [1, 2, 32]) {
    annotation.set(name("F"), PDFNumber.of(4 | flag));
    assert.equal(((await exporter.readSourceForEditing(new Blob([await doc.save()]), reader())).annotations).size, 0);
  }
  for (const flag of [64, 128, 512, 64 | 128 | 512]) {
    annotation.set(name("F"), PDFNumber.of(4 | flag));
    const restored = (await exporter.readSourceForEditing(new Blob([await doc.save()]), reader())).annotations;
    assert.equal(restored.get(0)[0].annotation.locked, true);
    assert.equal(restored.get(0)[0].annotation.kind, "external");
  }
});

test("表示専用PDFの生成は元のAPと複数の筆跡を保持する", async () => {
  const { doc, annotation } = await fixture();
  annotation.set(name("Subtype"), name("Ink"));
  annotation.set(name("InkList"), doc.context.obj([[20, 30, 40, 50], [70, 40, 120, 60]]));
  const file = new Blob([await doc.save()]);
  const exporter = createPdfExporter(lib);
  let appearanceBytes, reads = 0;
  const input = { arrayBuffer() { reads++; return file.arrayBuffer(); } };
  const restored = (await exporter.readSourceForEditing(input, reader(), bytes => { appearanceBytes = bytes; })).annotations;
  assert.equal(reads, 1, "外観の生成で元ファイルを再読込しない");
  assert.equal(restored.get(0)[0].annotation.appearancePageIndex, 0);
  const appearances = await PDFDocument.load(appearanceBytes);
  assert.equal(appearances.getPageCount(), 1);
  assert.equal(appearances.getPage(0).node.Annots(), undefined);
  const inputs = await exporter.loadExportSourcePdfs(new Map([[1, { file, reader: reader(), restoredAnnotations: restored }]]));
  const result = await PDFDocument.load(await exporter.assembleOutputPdf([
    { id: "1:0", sourcePdfId: 1, sourceIndex: 0, addedRotation: 0, annotations: [translateAnnotation(restored.get(0)[0].annotation, 5, 6)] },
  ], inputs));
  const ink = result.getPage(0).node.Annots().lookup(0).lookup(name("InkList"));
  assert.deepEqual(ink.asArray().map(stroke => stroke.asArray().map(value => value.asNumber())), [[25, 36, 45, 56], [75, 46, 125, 66]]);
});

test("範囲外の注釈も表示データから選択でき、リンク・フォームとポップアップは独立操作しない", async () => {
  const { doc, annotation } = await fixture();
  const exporter = createPdfExporter(lib);
  for (const subtype of ["Circle", "Stamp", "Polygon", "PolyLine", "Underline", "Squiggly", "StrikeOut", "Caret", "CustomMarkup"]) {
    annotation.set(name("Subtype"), name(subtype));
    const restored = (await exporter.readSourceForEditing(new Blob([await doc.save()]), reader())).annotations;
    assert.equal(restored.get(0)[0].annotation.subtype, subtype);
    assert.equal(annotationHandles(restored.get(0)[0].annotation, 1).length, 4);
  }
  for (const subtype of ["Link", "Widget", "Popup"]) {
    annotation.set(name("Subtype"), name(subtype));
    assert.equal(((await exporter.readSourceForEditing(new Blob([await doc.save()]), reader())).annotations).size, 0);
  }
});

test("変形と移動を合成して保存し、APは保持したまま座標を一度だけ変換する", async () => {
  const { doc } = await fixture();
  const file = new Blob([await doc.save()]);
  const exporter = createPdfExporter(lib);
  const restored = (await exporter.readSourceForEditing(file, reader())).annotations;
  const original = restored.get(0)[0].annotation;
  const moved = translateAnnotation(original, 7, -5);
  const scaled = resizeExternalAnnotation(moved, 25, 23, 2, .5);
  const current = translateAnnotation(scaled, 3, 4);
  assert.deepEqual(current.rect, [28, 27, 236, 44]);
  assert.equal(current.scaleX, 2);
  assert.equal(current.scaleY, .5);
  assert.deepEqual(original.rect, [18, 28, 122, 62]);
  const sources = await exporter.loadExportSourcePdfs(new Map([[1, { file, reader: reader(), restoredAnnotations: restored }]]));
  const page = { id: "1:0", sourcePdfId: 1, sourceIndex: 0, addedRotation: 0, annotations: [current] };
  const bytes = await exporter.assembleOutputPdf([page], sources);
  const result = await PDFDocument.load(bytes);
  const native = result.getPage(0).node.Annots().lookup(0);
  assert.deepEqual(native.lookup(name("Rect")).asArray().map(number => number.asNumber()), current.rect);
  assert.deepEqual(native.lookup(name("L")).asArray().map(number => number.asNumber()), [32, 28, 232, 43]);
  const originalDoc = await PDFDocument.load(await file.arrayBuffer());
  assert.deepEqual([...native.lookup(name("AP")).lookup(name("N")).getContents()],
    [...originalDoc.getPage(0).node.Annots().lookup(0).lookup(name("AP")).lookup(name("N")).getContents()]);
  assert.equal(native.lookup(name("Contents")).decodeText(), "Original comment");
  const reloadedFile = new Blob([bytes]);
  const reloaded = (await exporter.readSourceForEditing(reloadedFile, reader())).annotations;
  assert.equal(reloaded.get(0)[0].annotation.scaleX, 1);
  assert.equal(reloaded.get(0)[0].annotation.scaleY, 1);
  assert.equal(reloaded.get(0)[0].annotation.offsetX, 0);
  const again = await exporter.loadExportSourcePdfs(new Map([[1, { file: reloadedFile, reader: reader(), restoredAnnotations: reloaded }]]));
  const unchanged = await PDFDocument.load(await exporter.assembleOutputPdf([
    { ...page, annotations: [reloaded.get(0)[0].annotation] },
  ], again));
  assert.deepEqual(unchanged.getPage(0).node.Annots().lookup(0).lookup(name("L")).asArray().map(number => number.asNumber()), [32, 28, 232, 43]);
});

test("矢印は標準Line注釈の終点属性と表示データの両方に保存される", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  const codec = createPdfAnnotationCodec(lib);
  const annotation = { kind: "line", id: 1, nativeName: makeAnnotationName("line"), points: [[30, 50], [170, 50]],
    width: 3, color: "#ff0000", strokeTransparency: 25, arrowEnd: true };
  assert.equal(lineArrowPoints(annotation).length, 3);
  assert(annotationBounds(annotation).height > 0);
  await codec.write(doc, page, annotation);
  const ref = page.node.Annots().get(0);
  const native = doc.context.lookup(ref);
  assert.deepEqual(native.lookup(name("LE")).asArray().map(value => value.decodeText()), ["None", "ClosedArrow"]);
  assert.equal(codec.read(page, ref).annotation.arrowEnd, true);
  const bounds = native.lookup(name("Rect")).asArray().map(value => value.asNumber());
  assert(bounds[3] > bounds[1]);
  assert.equal(createExternalAnnotationCodec(lib).read(page, ref).annotation.subtype, "Line");
});


test("PDF.jsのSet型権限でも、許可された標準・外部注釈を初回から復元する", async () => {
  for (const external of [false, true]) {
    const { doc, annotation } = await fixture();
    if (!external) annotation.set(name("BS"), doc.context.obj({ W: 3, S: "S" }));
    const file = new Blob([await doc.save()]);
    const exporter = createPdfExporter(lib);
    for (const permissions of [[4, 16, 32], new Set([4, 16, 32])]) {
      const restored = (await exporter.readSourceForEditing(file, { ...reader(), getPermissions: async () => permissions })).annotations;
      assert.equal(restored.get(0).length, 1);
      assert.equal(restored.get(0)[0].annotation.kind, external ? "external" : "line");
    }
  }
});
test("文書の注釈変更権限がなくても、標準・外部注釈を初回から復元する", async () => {
  const { doc } = await fixture();
  const exporter = createPdfExporter(lib);
  for (const permissions of [new Set([4, 16]), new Set(), [4, 16], null]) {
    const restored = (await exporter.readSourceForEditing(new Blob([await doc.save()]), { ...reader(), getPermissions: async () => permissions })).annotations;
    assert.equal(restored.get(0).length, 1);
  }
});


test("Acrobat形式の手書き注釈の外観を透過で合成し、線の外の紙面を覆わない", async () => {
  Object.assign(globalThis, { DOMMatrix, ImageData, Path2D });
  const pdfjs = await import("../../src/vendor/pdfjs/build/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("../../src/vendor/pdfjs/build/pdf.worker.min.mjs", import.meta.url).href;
  const previousDocument = globalThis.document;
  globalThis.document = {
    createElement() {
      const canvas = createCanvas(1, 1);
      const getContext = canvas.getContext.bind(canvas);
      // Node Canvasでブラウザーの不透明な初期背景を再現する。
      canvas.getContext = (type, options) => {
        const ctx = getContext(type, options);
        if (options?.alpha === false) {
          ctx.save();
          ctx.fillStyle = "black";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.restore();
        }
        return ctx;
      };
      return canvas;
    },
  };
  try {
    for (const { multipleStrokes, legacy } of [
      { multipleStrokes: false, legacy: false }, { multipleStrokes: true, legacy: false },
      { multipleStrokes: false, legacy: true }, { multipleStrokes: true, legacy: true },
    ]) {
      const source = await PDFDocument.create();
      const page = source.addPage([100, 100]);
      const strokes = [[24, 44, 76, 44]];
      if (multipleStrokes) strokes.push([24, 56, 76, 56]);
      // 旧PDFの注釈画像が黒い矩形になったときのプレビュー経路を模擬する。
      const background = legacy ? "q 0 g 0 0 60 60 re f Q " : "";
      const paint = background + "0 1 0 RG 4 w 4 24 m 56 24 l S" + (multipleStrokes ? " 4 36 m 56 36 l S" : "");
      const appearance = source.context.register(source.context.flateStream(paint, {
        Type: "XObject", Subtype: "Form", BBox: [0, 0, 60, 60], Resources: {},
      }));
      const inkRef = source.context.register(source.context.obj({
        Type: "Annot", Subtype: "Ink", Rect: [20, 20, 80, 80], F: 4,
        NM: PDFString.of("Acrobat-ink"), InkList: strokes, C: [0, 0, 1], BS: { W: 4 },
        AP: { N: appearance },
      }));
      page.node.addAnnot(inkRef);
      const inputBytes = await source.save({ useObjectStreams: !legacy });
      if (legacy) inputBytes.set(new TextEncoder().encode("%PDF-1.3"));
      const file = new Blob([inputBytes]);
      let renderer;
      try {
        const exporter = createPdfExporter(lib);
        const readResult = await exporter.readSourceForEditing(file, reader(), async (bytes, inkPreviews) => {
          renderer = await openExternalAnnotationRenderer(pdfjs, bytes, "acrobat-ink-test", inkPreviews);
        });
        const [{ annotation }] = readResult.annotations.get(0);
        assert.equal(annotation.kind, multipleStrokes ? "external" : "pen");
        annotation.appearanceKey = "acrobat-ink-test:1";
        await renderer.prepare([annotation]);

        const surface = createCanvas(100, 100);
        const ctx = surface.getContext("2d");
        ctx.fillStyle = "#ffcc66";
        ctx.fillRect(0, 0, 100, 100);
        drawAnnotationsOnCanvas(surface, { width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] }, [annotation]);
        assert.deepEqual([...ctx.getImageData(30, 30, 1, 1).data], [255, 204, 102, 255]);
        assert.deepEqual([...ctx.getImageData(50, 56, 1, 1).data], legacy ? [0, 0, 255, 255] : [0, 255, 0, 255]);
        if (multipleStrokes) assert.deepEqual([...ctx.getImageData(50, 44, 1, 1).data],
          legacy ? [0, 0, 255, 255] : [0, 255, 0, 255]);

        const inputs = await exporter.loadExportSourcePdfs(new Map([[1, {
          file, reader: reader(), restoredAnnotations: readResult.annotations,
        }]]));
        const output = await PDFDocument.load(await exporter.assembleOutputPdf([
          { id: "ink", sourcePdfId: 1, sourceIndex: 0, addedRotation: 0, annotations: [annotation] },
        ], inputs));
        const savedInk = output.getPage(0).node.Annots().lookup(0, PDFDict);
        const savedAppearance = savedInk.lookup(name("AP"), PDFDict).lookup(name("N"));
        assert.equal(new TextDecoder().decode(lib.decodePDFRawStream(savedAppearance).decode()), paint);
      } finally {
        await renderer?.destroy();
      }
    }
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
