// 表示済みの下地と精細領域だけを保持する。位置と倍率は常に移動元から引き継ぐ。
export function createPreviewCache(byteLimit = 224 * 1024 * 1024) {
  const recent = new Map();
  let current;

  function canvases(view) {
    return view.entries.flatMap(entry => entry ? [entry.canvas, entry.detail?.canvas].filter(Boolean) : []);
  }

  function discard(id) {
    const view = recent.get(id);
    recent.delete(id);
    for (const canvas of canvases(view)) canvas.width = canvas.height = 0;
  }

  function activate(id, key, entries, pages) {
    // 到着先を先に取り出す。3ページ前への移動でその画像を追い出さない。
    recent.delete(id);
    if (current && current.id !== id) recent.set(current.id, current);
    for (const entry of entries) if (entry) delete entry.task;
    current = { id, key, entries };
    const live = new Set(pages.map(page => page.id));
    let bytes = 0;
    for (const [pageId, view] of [...recent].reverse()) {
      const size = canvases(view).reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0);
      if (!live.has(pageId) || bytes + size > byteLimit) discard(pageId);
      else bytes += size;
    }
    while (recent.size > 3) discard(recent.keys().next().value);
  }

  function clear() {
    for (const id of recent.keys()) discard(id);
    current = null;
  }

  function lookup(id, key) {
    const view = current?.id === id ? current : recent.get(id);
    return view?.key === key ? view.entries : null;
  }

  return { activate, clear, lookup };
}
