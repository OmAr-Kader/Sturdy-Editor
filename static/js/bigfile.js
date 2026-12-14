// static/js/bigfile.js
/* Large-document support: chunked reads of the session mirror for WebKit.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   There is no feature cutoff any more: every document below the helper's open limit (256 MB)
   keeps preview (windowed), the fence tool, Split, Compare and the journal draft. What remains
   here is the chunked /api/doc/text reader that loads a document without one huge request or
   string, with progress in the status line, plus the huge-document flag that only guards
   memory-adjacent things (serializing undo history, the no-server localStorage draft). */

'use strict';

const BIG_LIMIT = 512 * 1024;            // lean editor options and the huge-document flag kick in here
const BIG_CHUNK = 1024 * 1024;           // /api/doc/text chunk size
const MAX_NATIVE_FILE_SIZE = 10 * 1024 * 1024;   // /api/read refuses files above this (MAX_FILE in src/resolve.rs): read larger ones in chunks
let hugeMode = false;                    // memory guard only — never a feature gate

function setHugeMode(on) {
  hugeMode = !!on;
}

/* Reads the session mirror in chunks through /api/doc/text, so no single request or string is ever
   huge and the status line can show progress. The mirror is already normalized exactly like the
   editor's document (no BOM, LF line endings), so the chunks concatenate directly; the caller
   loads the assembled text with one loadDocument swap. */
async function readSessionText(meta, totalBytes) {
  const name = meta && meta.name ? meta.name : 'document';
  const total = totalBytes || (meta && meta.bytes) || 0;
  const quiet = !meta;   // a background reconcile read must not touch the status line
  const sess = docSession;
  const parts = [];
  let offset = 0;
  if (total && !quiet) setStatus(`Opening ${name} — 0%`);
  try {
    while (true) {
      const r = await api('/api/doc/text', { client: clientId(), offset, length: BIG_CHUNK }, 15000);
      if (typeof r.next !== 'number' || (r.next <= offset && !r.done)) {
        throw new Error('The helper returned an invalid file chunk');
      }
      parts.push(r.content || '');
      offset = r.next;
      if (total && !quiet) setStatus(`Opening ${name} — ${Math.min(100, Math.round(offset * 100 / total))}%`);
      if (r.done) break;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const text = parts.join('');
    if (sess && docSession === sess) sess.mirrorLen = text.length;
    return text;
  } catch (err) {
    if (!quiet) setStatus(`Opening ${name} failed: ${err.message}`, true);
    throw err;
  }
}

// Chunked reads can hit a transient helper restart or timeout mid-document. Retry the read
// instead of leaving the editor blank while the link is still valid.
async function readSessionTextWithRetry(meta, totalBytes, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try { return await readSessionText(meta, totalBytes); }
    catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(300 * (i + 1));
    }
  }
  throw lastErr;
}

// The Swift app's Find used to reveal the match in the virtualized textarea. CodeMirror keeps
// the selection visible on its own; scrolling to it is all that is left to do here.
window.mdEditorRevealFind = () => {
  try {
    const head = ed.view.state.selection.main.head;
    ed.view.dispatch({ effects: ed.view.constructor.scrollIntoView(head, { y: 'center' }) });
  } catch (e) { /* best effort */ }
};
