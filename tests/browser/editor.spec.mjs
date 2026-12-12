import { createRequire } from "node:module";
import { loadImage } from "@napi-rs/canvas";
import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, pdfLib } from "../support/pdf-fixtures.mjs";

const fflate = createRequire(import.meta.url)("../../src/vendor/fflate/index.js");
const app = new URL("../../dist/pdf-editor.html", import.meta.url);
const staticRoot = fileURLToPath(new URL("../../src/", import.meta.url));
const mime = {
  ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript",
  ".css": "text/css", ".wasm": "application/wasm",
};
const input = page => page.locator("#file-input");
const cards = page => page.locator("#page-grid .page-card");
const download = page => page.locator("#export-menu-toggle");
const banner = page => page.locator("#editor-toast");
const message = page => page.locator("#toast-message");

async function openApp(page, url = app.href) {
  await page.goto(url);
  await expect(page.locator("#add-files")).toBeEnabled();
}

async function documentFile(name, { width = 240, password, field, script, invalidAnnots } = {}) {
  const doc = await pdfLib.PDFDocument.create();
  doc.setTitle(name);
  const pdfPage = doc.addPage([width, 300]);
  pdfPage.drawText("Synthetic browser fixture", { x: 12, y: 255, size: 13 });
  if (field) {
    const value = doc.getForm().createTextField(field);
    value.setText(name);
    value.addToPage(pdfPage, { x: 20, y: 180, width: 160, height: 18 });
  }
  if (script) doc.catalog.set(pdfLib.PDFName.of("Names"), doc.context.obj({ JavaScript: {
    Names: [pdfLib.PDFString.of("synthetic"), { S: "JavaScript", JS: pdfLib.PDFString.of("") }],
  } }));
  if (invalidAnnots) pdfPage.node.set(pdfLib.PDFName.of("Annots"), doc.context.register(doc.context.obj({})));
  if (password) doc.encrypt({ algorithm: "AES-256", userPassword: password, ownerPassword: "synthetic-owner" });
  return { name, mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) };
}

async function save(page) {
  const completed = page.waitForEvent("download");
  await page.locator("#export-submit").click();
  const result = await completed;
  return { name: result.suggestedFilename(), bytes: await readFile(await result.path()) };
}

for (const mode of ["standalone", "static"]) {
  test(`起動・読込・書き出し: ${mode}`, async ({ page }) => {
    if (mode === "standalone") {
      await page.context().setOffline(true);
      await openApp(page);
    } else {
      // Simulate a static host at a subpath. No web server is shipped or needed for this test.
      const base = "https://pdf-editor.test/tool/";
      await page.context().route(base + "**", async route => {
        const relative = new URL(route.request().url()).pathname.slice("/tool/".length);
        const path = resolve(staticRoot, relative || "index.html");
        if (!path.startsWith(staticRoot.endsWith(sep) ? staticRoot : staticRoot + sep)) return route.abort();
        await route.fulfill({ path, contentType: mime[extname(path)] ?? "application/octet-stream" });
      });
      await openApp(page, base);
    }
    const source = fixture("annotations/embedded-font-annotation.pdf");
    await input(page).setInputFiles(fileURLToPath(source));
    await expect(page.locator("#preview-sheet")).toBeVisible();
    await download(page).click();
    const result = await save(page);
    const original = await pdfLib.PDFDocument.load(await readFile(source));
    const doc = await pdfLib.PDFDocument.load(result.bytes);
    assert.equal(doc.getPageCount(), original.getPageCount());
    for (const [i, saved] of doc.getPages().entries()) {
      assert.equal(saved.node.Annots()?.size(), original.getPage(i).node.Annots()?.size());
    }
    await expect(banner(page)).toBeHidden();
  });
}

for (const [width, height] of [[1220, 800], [390, 600]]) {
  test(`注意とエラーは作業領域を動かさない: ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openApp(page);
    const layout = () => page.locator("#workspace").boundingBox();
    const invalid = { name: "invalid.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a PDF") };
    const before = await layout();
    await input(page).setInputFiles(invalid);
    await expect(banner(page)).toHaveClass("editor-toast error");
    assert.deepEqual(await layout(), before);
    await page.locator("#dismiss-toast").click();
    assert.deepEqual(await layout(), before);

    await input(page).setInputFiles(await documentFile("first.pdf", { field: "customer", script: true }));
    await expect(message(page)).toContainText("フォーム");
    await expect(message(page)).toContainText("スクリプト");
    await input(page).setInputFiles(await documentFile("second.pdf", { field: "customer" }));
    await expect(message(page)).toContainText("「customer」：first.pdf、second.pdf");
    await expect(cards(page)).toHaveCount(2);
    const visible = await layout();
    await message(page).focus();
    await page.keyboard.press("Delete");
    await expect(cards(page)).toHaveCount(2);
    await page.locator("#dismiss-toast").click();
    assert.deepEqual(await layout(), visible);
    await expect(download(page)).toBeFocused();
    await download(page).click();
    await page.locator("#export-layout").selectOption("zip");
    assert.match((await save(page)).name, /\.zip$/);
    await expect(banner(page)).toBeHidden();
  });
}

test("書き出し失敗はトーストで伝え、編集画面を使い続けられる", async ({ page }) => {
  await openApp(page);
  await input(page).setInputFiles(await documentFile("invalid-annots.pdf", { invalidAnnots: true }));
  await download(page).click();
  await page.locator("#export-submit").click();
  await expect(banner(page)).toHaveClass("editor-toast error");
  await expect(message(page)).toContainText("書き出しに失敗しました");
  await expect(message(page)).toContainText("注釈一覧を読み取れません");
  await expect(cards(page)).toHaveCount(1);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(download(page)).toBeEnabled();
});

for (const width of [1220, 320]) {
  test(`進捗は読み込み中だけ表示し、入力・キャンセル後に消える: ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openApp(page);
    const heading = page.locator("#pages-panel > header");
    const count = heading.locator("#page-import-count");
    const filename = heading.locator("#page-import-filename");
    const before = await heading.boundingBox();
    await expect(count).toBeEmpty();
    const firstName = "first-" + "long".repeat(40) + ".pdf";
    await input(page).setInputFiles([
      await documentFile(firstName, { password: "reader-pass" }),
      await documentFile("second.pdf", { password: "other-pass" }),
    ]);
    const password = page.locator("#source-password");
    await expect(password).toBeFocused();
    await expect(count).toHaveText("読み込み中 1/2件");
    await expect(filename).toHaveText(firstName);
    const indicator = await count.boundingBox();
    assert(indicator.width > 0 && indicator.x + indicator.width <= before.x + before.width);
    assert.deepEqual(await heading.boundingBox(), before);
    await password.fill("reader-pass");
    await password.press("Enter");
    await expect(count).toHaveText("読み込み中 2/2件");
    await expect(filename).toHaveText("second.pdf");
    await expect(password).toBeFocused();
    await password.press("Escape");
    await expect(page.locator("#source-password-dialog")).toBeHidden();
    await expect(cards(page)).toHaveCount(1);
    await expect(count).toBeEmpty();
    await expect(filename).toBeEmpty();
    assert.deepEqual(await heading.boundingBox(), before);
  });
}

test("読込を取り消して別の原稿を追加すると、新しいタイトルで保存する", async ({ page }) => {
  await openApp(page);
  await input(page).setInputFiles(await documentFile("A.pdf"));
  await page.locator("#undo").click();
  await expect(cards(page)).toHaveCount(0);
  await input(page).setInputFiles(await documentFile("B.pdf"));
  await download(page).click();
  await expect(page.locator("#pdf-title")).toHaveValue("B.pdf");
  const output = await pdfLib.PDFDocument.load((await save(page)).bytes);
  assert.equal(output.getTitle(), "B.pdf");
});

test("対象範囲に応じて件数と出力内容が一致し、備考に原稿名を追加しない", async ({ page }) => {
  await openApp(page);
  await input(page).setInputFiles([
    await documentFile("A.pdf", { width: 100 }),
    await documentFile("B.pdf", { width: 200 }),
  ]);
  await expect(cards(page)).toHaveCount(2);
  await page.locator(".page-pick").nth(1).click();
  await download(page).click();
  const count = page.locator("#export-menu-count");
  const notes = page.locator("#pdf-notes");
  await expect(count).toHaveText("書き出し対象 2ページ");
  await expect(notes).toHaveValue("");
  const merged = await pdfLib.PDFDocument.load((await save(page)).bytes);
  const info = merged.context.lookup(merged.context.trailerInfo.Info);
  assert.equal(info.lookup(pdfLib.PDFName.of("Notes")).decodeText(), "");
  await download(page).click();
  await page.locator("#export-scope").selectOption("selected");
  await expect(count).toHaveText("書き出し対象 1ページ");
  await expect(notes).toHaveValue("");
  await expect(page.locator("#output-name")).toHaveAttribute("placeholder", "B_edit.pdf");
  const result = await save(page);
  assert.equal(result.name, "B_edit.pdf");
  const doc = await pdfLib.PDFDocument.load(result.bytes);
  assert.deepEqual(doc.getPages().map(p => p.getWidth()), [200]);
});

test("新規生成と再利用のダウンロードが取り消されても、再試行まで離脱警告を残す", async ({ page }) => {
  await openApp(page);
  await input(page).setInputFiles(await documentFile("cancel.pdf"));
  await page.locator("#rotate-pages-right").click();
  await page.evaluate(() => {
    let remaining = 2;
    document.addEventListener("click", event => {
      if (event.target.matches("a[download]") && remaining-- > 0) event.preventDefault();
    });
  });
  const dirty = () => page.evaluate(() => !dispatchEvent(new Event("beforeunload", { cancelable: true })));
  for (let attempt = 0; attempt < 2; attempt++) {
    await download(page).click();
    await page.locator("#export-submit").click();
    await expect(download(page)).toBeEnabled();
    await expect(message(page)).toContainText("再試行");
    expect(await dirty()).toBe(true);
  }
  await download(page).click();
  await save(page);
  expect(await dirty()).toBe(false);
});

test("部分出力後は離脱警告を維持し、全ページの結合PDF出力後に解除する", async ({ page }) => {
  const warnsOnLeave = () => page.evaluate(() =>
    !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await openApp(page);
  await input(page).setInputFiles([await documentFile("A.pdf"), await documentFile("B.pdf")]);
  await expect(cards(page)).toHaveCount(2);
  await page.locator(".page-pick").nth(1).click();
  expect(await warnsOnLeave()).toBe(true);
  await download(page).click();
  await page.locator("#export-scope").selectOption("selected");
  await save(page);
  expect(await warnsOnLeave()).toBe(true);
  await download(page).click();
  await page.locator("#export-scope").selectOption("all");
  await save(page);
  expect(await warnsOnLeave()).toBe(false);
});

test("高さの限られた画面でも書き込みツールを開ける", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 220 });
  await openApp(page);
  await input(page).setInputFiles(fileURLToPath(fixture("regression/rich-boxes.pdf")));
  await expect(cards(page)).toHaveCount(4);
  await page.locator("#preview-tools-toggle").click();
  await expect(page.locator("#preview-edit-bars")).toBeVisible();
});

test("画面で追加した矩形がPDFの注釈として出力される", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openApp(page);
  await input(page).setInputFiles(await documentFile("drawing.pdf"));
  await expect(page.locator("#preview-sheet")).toBeVisible();
  await page.locator("#preview-tools-toggle").click();
  await page.locator('[data-tool="rect"]').click();
  const overlay = await page.locator("#preview-overlay").boundingBox();
  assert.ok(overlay);
  const x = overlay.x + overlay.width * .25, y = overlay.y + overlay.height * .25;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 48, y + 38, { steps: 5 });
  await page.mouse.up();
  await download(page).click();
  const doc = await pdfLib.PDFDocument.load((await save(page)).bytes);
  const annotations = doc.getPage(0).node.Annots();
  assert.equal(annotations.size(), 1);
  assert.equal(annotations.lookup(0).lookup(pdfLib.PDFName.of("Subtype")).toString(), "/Square");
});

test("ページ別出力の進捗から中断し、文書を保持して再試行できる", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openApp(page);
  await input(page).setInputFiles([await documentFile("A.pdf"), await documentFile("B.pdf")]);
  await download(page).click();
  await page.locator("#export-layout").selectOption("zip");
  const files = [];
  page.on("download", file => files.push(file));
  // 小さな原稿でも1ページ目の処理中に確実に中断する。
  await page.evaluate(() => {
    const status = document.querySelector("#export-progress-text");
    const watch = new MutationObserver(() => {
      if (!status.textContent.includes("1 / 2")) return;
      watch.disconnect();
      const cancel = document.querySelector("#export-cancel");
      const bounds = cancel.getBoundingClientRect();
      if (bounds.width && bounds.left >= 0 && bounds.right <= innerWidth) cancel.click();
    });
    watch.observe(status, { childList: true });
  });
  await page.locator("#export-submit").click();
  await expect(message(page)).toContainText("中断しました");
  await expect(page.locator("#export-progress")).toBeHidden();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.locator("#undo")).toBeEnabled();
  assert.equal(files.length, 0);
  await download(page).click();
  assert.match((await save(page)).name, /\.zip$/);
  assert.equal(files.length, 1);
});

test("拡大とパンを保ち、3ページ前の下地と同じ位置の精細画像を再利用する", async ({ page }) => {
  await openApp(page);
  const doc = await pdfLib.PDFDocument.create();
  for (let i = 1; i <= 4; i++) doc.addPage([600, 800]).drawText(String(i));
  await input(page).setInputFiles({ name: "pages.pdf", mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) });
  await expect(page.locator("#zoom-in")).toBeEnabled();
  await page.evaluate(() => {
    for (let i = 0; i < 12; i++) document.querySelector("#zoom-in").click();
  });
  const stage = page.locator("#preview-stage");
  const detail = page.locator("#preview-base .preview-detail");
  await expect(detail).toBeVisible();
  await stage.evaluate(el => {
    window.initialDetail = el.querySelector(".preview-detail");
    el.scrollBy(360, 290);
  });
  await page.waitForFunction(() => !window.initialDetail.isConnected);
  const position = () => page.locator("#preview-surface").evaluate(el => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return [left, top, width, height].map(Math.round);
  });
  const initial = await position();
  await page.evaluate(() => { window.originalLayers = [...document.querySelectorAll("#preview-base canvas")]; });
  for (let i = 2; i <= 4; i++) {
    await page.locator("#preview-next").click();
    await expect(page.locator("#preview-active-page")).toHaveAttribute("aria-label", new RegExp("^" + i + "ページ"));
    await expect(detail).toBeVisible();
    assert.deepEqual(await position(), initial);
  }
  await stage.evaluate(el => el.scrollBy(32, 24));
  const moved = await position();
  await page.locator(".page-pick").first().click();
  await expect(page.locator("#preview-active-page")).toHaveAttribute("aria-label", /^1ページ/);
  assert.deepEqual(await position(), moved);
  assert.equal(await page.evaluate(() => window.originalLayers.length === 2 &&
    window.originalLayers.every(c => c.parentNode === document.querySelector("#preview-base"))), true);
});

test("高倍率の注釈は画面の密度で描画し、パン後も用紙上の位置に追従する", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2 });
  try {
    await openApp(page);
    await input(page).setInputFiles(await documentFile("zoom.pdf"));
    await expect(page.locator("#preview-sheet")).toBeVisible();
    await page.locator("#preview-tools-toggle").click();
    await page.locator('[data-tool="rect"]').click();
    await page.evaluate(() => {
      for (let i = 0; i < 12; i++) document.querySelector("#zoom-in").click();
    });
    await expect(page.locator(".preview-detail")).toBeVisible();
    const stage = page.locator("#preview-stage");
    const box = await stage.boundingBox();
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 160, y + 120, { steps: 5 });
    await page.mouse.up();
    const marks = page.locator("#preview-marks");
    await expect(marks).toBeVisible();
    const painted = (x, y) => marks.evaluate((canvas, [x, y]) => {
      const bounds = canvas.getBoundingClientRect();
      const scale = canvas.width / bounds.width;
      if (Math.abs(scale - 2) > .01 || canvas.width >= 3000) return false;
      const data = canvas.getContext("2d").getImageData((x - bounds.left) * scale - 3, (y - bounds.top) * scale - 3, 7, 7).data;
      return data.some((value, i) => i % 4 === 3 && value > 0);
    }, [x, y]);
    await expect.poll(() => painted(x, y + 40)).toBe(true);
    await stage.evaluate(el => el.scrollBy(135, 110));
    await expect.poll(() => painted(x - 135, y - 70)).toBe(true);
  } finally {
    await page.close();
  }
});

test("長辺が16,384画素を超えるPNG・JPEGを指定した寸法で保存できる", async ({ page }) => {
  await openApp(page);
  const doc = await pdfLib.PDFDocument.create();
  doc.addPage([9600, 48]);
  await input(page).setInputFiles({ name: "wide.pdf", mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) });
  for (const format of ["png", "jpg"]) {
    await download(page).click();
    await page.locator("#export-format").selectOption(format);
    const result = await save(page);
    const entries = fflate.unzipSync(result.bytes);
    const [bytes] = Object.values(entries);
    const bitmap = await loadImage(Buffer.from(bytes));
    assert.deepEqual([bitmap.width, bitmap.height], [20000, 100]);
  }
});

test("解像度は4段階から選び、PNG・JPEGとも200 DPIで指定どおりに保存する", async ({ page }) => {
  await openApp(page);
  const doc = await pdfLib.PDFDocument.create();
  doc.addPage([72, 36]);
  await input(page).setInputFiles({ name: "dpi.pdf", mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) });
  for (const format of ["png", "jpg"]) {
    await download(page).click();
    await page.locator("#export-format").selectOption(format);
    const dpi = page.locator("#image-dpi");
    await expect(dpi.locator("option")).toHaveText(["150 DPI", "200 DPI", "300 DPI", "600 DPI"]);
    await dpi.selectOption("200");
    const result = await save(page);
    const bytes = Buffer.from(Object.values(fflate.unzipSync(result.bytes))[0]);
    const bitmap = await loadImage(bytes);
    assert.deepEqual([bitmap.width, bitmap.height], [200, 100]);
    if (format === "png") assert.equal(bytes.readUInt32BE(bytes.indexOf("pHYs") + 4), Math.round(200 / 0.0254));
    else assert.equal(bytes.readUInt16BE(14), 200);
  }
});
