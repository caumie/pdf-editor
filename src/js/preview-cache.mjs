// 表示済みの下地と精細領域だけを保持する。位置と倍率は常に移動元から引き継ぐ。
export function createPreviewCache(byteLimit = 128 * 1024 * 1024) {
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
    for (const pageId of recent.keys()) if (!live.has(pageId)) discard(pageId);
    while (recent.size > 3) discard(recent.keys().next().value);

    // 画面が大きくても3ページの下地を優先し、古い精細画像から間引く。
    const bytes = canvas => canvas.width * canvas.height * 4;
    let remaining = byteLimit;
    for (const [pageId, view] of [...recent].reverse()) {
      const size = view.entries.reduce((sum, entry) => sum + (entry ? bytes(entry.canvas) : 0), 0);
      if (size > remaining) discard(pageId);
      else remaining -= size;
    }
    for (const view of [...recent.values()].reverse()) {
      for (const entry of view.entries) {
        if (!entry?.detail) continue;
        const size = bytes(entry.detail.canvas);
        if (size <= remaining) remaining -= size;
        else {
          entry.detail.canvas.width = entry.detail.canvas.height = 0;
          entry.detail = null;
        }
      }
    }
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
