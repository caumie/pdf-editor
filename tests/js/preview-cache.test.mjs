import test from "node:test";
import assert from "node:assert/strict";
import { createPreviewCache } from "../../src/js/preview-cache.mjs";

test("現在のページと直前3ページの下地と精細領域を保持し、再訪で順序を更新する", () => {
  const cache = createPreviewCache();
  const pages = Array.from("abcde", id => ({ id }));
  const entries = pages.map(() => [{ canvas: { width: 8, height: 8 }, detail: { canvas: { width: 2, height: 2 } } }]);
  const show = i => cache.activate(pages[i].id, "key", entries[i], pages);
  [0,1,2,3].forEach(show);
  assert.equal(cache.lookup("a", "key"), entries[0]);
  assert.equal(cache.lookup("a", "rotated"), null);
  show(0); show(4);
  assert.equal(cache.lookup("b", "key"), null);
  assert.equal(entries[1][0].detail.canvas.width, 0);
  assert.equal(cache.lookup("a", "key"), entries[0]);
  cache.clear();
  assert.equal(cache.lookup("a", "key"), null);
});

test("直前のページでも保持容量を超える画像を残さない", () => {
  const cache = createPreviewCache(10);
  const pages = [{id: "a"}, {id: "b"}];
  cache.activate("a", "key", [{ canvas: { width: 2, height: 2 } }], pages);
  cache.activate("b", "key", [], pages);
  assert.equal(cache.lookup("a", "key"), null);
});
