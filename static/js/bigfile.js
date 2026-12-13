// static/js/bigfile.js
/* Large-file mode: progressive disk reads for WebKit.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   The editing surface is plain CodeMirror 6 now — it handles multi-megabyte documents natively (its
   document is a rope, and it only mounts the visible lines in the DOM), so the old virtualized
   renderer, line index and windowed colouring are gone. What remains is the chunked /api/readrange
   reader (loading a large file without one huge request or string), and the flags that turn the
   preview, autosave and the fence tool off while a document is large. */
'use strict';

const BIG_LIMIT = 512 * 1024;
const BIG_CHUNK = 1024 * 1024;
const MAX_NATIVE_FILE_SIZE = 10 * 1024 * 1024;   // /api/read refuses files above this (MAX_FILE in src/resolve.rs): read larger ones in chunks
let bigMode = false;
let bigTextLength = 0;   // kept in step by documentEdited() without an O(n) toString() per keystroke

function setBigMode(on) {
  on = !!on;
  if (bigMode === on) return;
  bigMode = on;
  app.toggleAttribute('data-large', on);
  fenceSelect.disabled = on;
  // No preview for a large document (the rendered DOM would be huge); the editor spans the pane.
  document.querySelectorAll('.seg button[data-view="split"], .seg button[data-view="preview"]').forEach((b) => { b.disabled = on; });
  if (on) {
    bigTextLength = ed.view.state.doc.length;
    // Force the editor-only view without copying the (previous) Compare text back into the
    // editor: this runs while a new large document is being loaded.
    applyView('edit', false);
    preview.replaceChildren();
    previewBlocks = [];   // those nodes no longer exist; a later block diff must start over
    setStatus('Large-file mode — editing stays live, the Markdown preview is off');
  } else {
    refreshView();
  }
}

/* Reads a large file in 128 KB chunks through /api/readrange, so no single request or string is ever
   huge and the status line can show progress. CRLF pairs split across a chunk boundary are joined
   again; the assembled text is loaded into the editor by the caller (applyDocument). */
async function readDocumentIncrementally(path, meta) {
  let offset = 0, sawCrlf = false, pendingCr = '';
  let readonly = false, reason = '';
  const parts = [];
  setStatus(`Opening ${meta.name} — 0%`);
  try {
    while (offset < meta.bytes) {
      const r = await api('/api/readrange', { path, offset, length: BIG_CHUNK }, 15000);
      if (r.offset !== offset || r.next <= offset) throw new Error('The helper returned an invalid file chunk');
      if (r.readonly) { readonly = true; reason ||= r.reason || ''; }
      let chunk = r.content || '';
      if (offset === 0) chunk = chunk.replace(/^\uFEFF/, '');
      chunk = pendingCr + chunk;
      pendingCr = !r.done && chunk.endsWith('\r') ? '\r' : '';
      if (pendingCr) chunk = chunk.slice(0, -1);
      sawCrlf ||= chunk.includes('\r\n');
      parts.push(chunk.replace(/\r\n/g, '\n'));
      offset = r.next;
      setStatus(`Opening ${meta.name} — ${Math.min(100, Math.round(offset * 100 / meta.bytes))}%`);
      if (r.done) break;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return { text: parts.join(''), crlf: sawCrlf, readonly, reason };
  } catch (err) {
    setStatus(`Opening ${meta.name} failed: ${err.message}`, true);
    throw err;
  }
}

// The Swift app's Find used to reveal the match in the virtualized textarea. CodeMirror keeps the
// selection visible on its own; scrolling to it is all that is left to do here.
window.mdEditorRevealFind = () => {
  try {
    const head = ed.view.state.selection.main.head;
    ed.view.dispatch({ effects: ed.view.constructor.scrollIntoView(head, { y: 'center' }) });
  } catch (e) { /* best effort */ }
};
