/* Large-file mode: bounded DOM and progressive file reads for WebKit.
   The native textarea remains the editing surface (IME, selection and accessibility stay native),
   while the expensive decoration DOM contains only the visible lines. */
'use strict';

const BIG_LIMIT = 512 * 1024;
const BIG_CHUNK = 128 * 1024;
const BIG_PASTE_CHUNK = 128 * 1024;
const BIG_OVERSCAN = 35;
const BIG_COLOR_CONTEXT = 200;
let bigMode = false;
let bigLineStarts = [0];
let bigPaintKey = '';
let bigEdit = null;
let bigSourceLines = [];
let bigIndexIsCurrent = false;
let bigTextLength = 0;
let bigRevision = 0;
let bigColorTimer = 0;
let bigColorSeq = 0;
let bigVisible = null;
let bigColorCache = new Map();

function indexBigLines(text) {
  const starts = [0];
  let at = -1;
  while ((at = text.indexOf('\n', at + 1)) !== -1) starts.push(at + 1);
  bigLineStarts = starts;
  bigSourceLines = text.split('\n');
  bigTextLength = text.length;
  bigRevision++;
  document.documentElement.style.setProperty('--big-lines', String(starts.length));
}

function setBigMode(on) {
  on = !!on;
  if (bigMode === on) return;
  bigMode = on;
  app.toggleAttribute('data-large', on);
  typingAssist();
  fenceSelect.disabled = on;
  bigPaintKey = '';
  bigVisible = null;
  bigColorCache.clear();
  clearTimeout(bigColorTimer);
  bigColorSeq++;
  if (on) {
    indexBigLines(editor.value);
    applyView('edit');
    preview.replaceChildren();
    setStatus('Large-file mode — native text editing with a virtualized visible-line overlay');
  } else {
    bigSourceLines = [];
    hl.style.transform = '';
    refreshView();
  }
}

function bigLineAt(offset) {
  let lo = 0, hi = bigLineStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bigLineStarts[mid] <= offset) lo = mid + 1; else hi = mid;
  }
  return Math.max(0, lo - 1);
}

function paintBigEditor() {
  if (!bigMode) return false;
  const lh = parseFloat(getComputedStyle(editor).lineHeight) || 24;
  const first = Math.max(0, Math.floor(editor.scrollTop / lh) - BIG_OVERSCAN);
  const count = Math.ceil(editor.clientHeight / lh) + BIG_OVERSCAN * 2;
  const last = Math.min(bigLineStarts.length, first + count);
  const key = first + ':' + last + ':' + bigTextLength;
  if (key === bigPaintKey) return true;
  bigPaintKey = key;
  const lines = bigSourceLines.slice(first, last);
  hl.innerHTML = lines.map((line) => '<span>' + escapeHtml(line) + '\n</span>').join('');
  hl.style.transform = `translate(${-editor.scrollLeft}px, calc(var(--padt) + ${first} * var(--lh) - ${editor.scrollTop}px))`;
  // Large mode does not use highlight.js's full-document synchronization state.
  layerText = null;
  layerLines = bigLineStarts.length;
  bigVisible = { first, last, revision: bigRevision, lines };
  scheduleBigColor();
  return true;
}

// Colour only the mounted window. Large files must never build a token DOM for every line, but
// plain virtualization alone made .log and every other code file appear uncoloured. `/hl/blocks`
// runs in Rust; the response replaces only these ~viewport lines and is discarded after any edit
// or scroll. Log colouring is line-local, so it is exact. Stateful code grammars restart at the
// window boundary, a deliberate bounded-memory tradeoff for large files.
function scheduleBigColor() {
  clearTimeout(bigColorTimer);
  if (!bigVisible) return;
  const visible = bigVisible;
  bigColorTimer = setTimeout(() => colorBigWindow(visible), 20);
}

async function colorBigWindow(visible) {
  const seq = ++bigColorSeq;
  const mode = codeLang ? 'code' : 'md';
  const lang = codeLang ? docExt : null;
  const key = mode + ':' + (lang || '') + ':' + visible.revision + ':' + visible.first + ':' + visible.last;
  let result;
  if (bigColorCache.has(key)) result = bigColorCache.get(key);
  else {
    try {
      // A bounded prefix lets stateful grammars see nearby opening comments/fences without sending
      // the whole large file. Log mode is line-local and does not depend on this context.
      const contextFirst = Math.max(0, visible.first - BIG_COLOR_CONTEXT);
      const contextLines = bigSourceLines.slice(contextFirst, visible.last);
      const r = await api('/api/hl/blocks', { items: [{ mode, lang, text: contextLines.join('\n') }] }, 10000);
      result = r.results && r.results[0];
      if (result && result.ok) {
        result = { ok: true, lines: result.lines.slice(visible.first - contextFirst) };
        bigColorCache.set(key, result);
        while (bigColorCache.size > 12) bigColorCache.delete(bigColorCache.keys().next().value);
      }
    } catch (err) { return; }
  }
  if (seq !== bigColorSeq || !bigMode || !bigVisible ||
      bigVisible.first !== visible.first || bigVisible.last !== visible.last ||
      bigVisible.revision !== visible.revision || !result || !result.ok ||
      result.lines.length !== visible.lines.length) return;
  hl.innerHTML = result.lines.map((line) => '<span>' + line + '\n</span>').join('');
}

const nextPaint = () => new Promise((resolve) => requestAnimationFrame(resolve));

function lockLargeEdit(message) {
  editor.readOnly = true;
  app.dataset.busy = 'true';
  app.setAttribute('aria-busy', 'true');
  setStatus(message);
}

function unlockLargeEdit() {
  editor.readOnly = false;
  delete app.dataset.busy;
  app.removeAttribute('aria-busy');
  typingAssist();
}

// Build the line model in bounded slices and yield every few milliseconds. This is used for a
// programmatic replacement or huge paste; normal keystrokes keep using the splice path below.
async function indexBigLinesCooperatively(text) {
  const starts = [0], lines = [];
  let lineStart = 0, sliceStart = performance.now();
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
      lines.push(text.slice(lineStart, i));
      lineStart = i + 1;
    }
    if (i % 65536 === 0 && performance.now() - sliceStart > 7) {
      await nextPaint();
      sliceStart = performance.now();
    }
  }
  lines.push(text.slice(lineStart));
  bigLineStarts = starts;
  bigSourceLines = lines;
  bigTextLength = text.length;
  bigRevision++;
  document.documentElement.style.setProperty('--big-lines', String(starts.length));
}

function refreshBigIndex() {
  if (!bigMode && editor.value.length < BIG_LIMIT) return;
  setBigMode(true);
  if (bigIndexIsCurrent) {
    bigIndexIsCurrent = false;
    bigEdit = null;
    bigPaintKey = '';
    paintBigEditor();
    return;
  }
  if (bigEdit) {
    const { start, end, oldLength } = bigEdit;
    const insertedLength = editor.value.length - oldLength + (end - start);
    if (insertedLength >= 0) {
      const inserted = editor.value.slice(start, start + insertedLength);
      const shift = insertedLength - (end - start);
      const firstLine = bigLineAt(start);
      const lastLine = bigLineAt(end);
      const before = bigSourceLines[firstLine].slice(0, start - bigLineStarts[firstLine]);
      const after = bigSourceLines[lastLine].slice(end - bigLineStarts[lastLine]);
      bigSourceLines.splice(firstLine, lastLine - firstLine + 1, ...(before + inserted + after).split('\n'));
      const kept = bigLineStarts.filter((p) => p <= start || p > end).map((p) => p > end ? p + shift : p);
      for (let at = inserted.indexOf('\n'); at !== -1; at = inserted.indexOf('\n', at + 1)) kept.push(start + at + 1);
      kept.sort((a, b) => a - b);
      bigLineStarts = kept;
      bigTextLength = editor.value.length;
      bigRevision++;
      bigColorCache.clear();
      document.documentElement.style.setProperty('--big-lines', String(kept.length));
    } else indexBigLines(editor.value);
  } else indexBigLines(editor.value); // programmatic/IME edit: correctness fallback
  bigEdit = null;
  bigPaintKey = '';
  paintBigEditor();
}

async function readDocumentIncrementally(path, meta) {
  let offset = 0;
  let chars = 0;
  let sawCrlf = false;
  let pendingCr = '';
  lockLargeEdit(`Opening ${meta.name} — 0%`);
  editor.value = '';
  setBigMode(true);
  bigLineStarts = [0]; bigSourceLines = ['']; bigTextLength = 0; bigRevision++; bigPaintKey = '';
  try {
    while (offset < meta.bytes) {
      const r = await api('/api/readrange', { path, offset, length: BIG_CHUNK }, 15000);
      if (r.offset !== offset || r.next <= offset) throw new Error('The helper returned an invalid file chunk');
      let chunk = r.content || '';
      if (offset === 0) chunk = chunk.replace(/^\uFEFF/, '');
      chunk = pendingCr + chunk;
      pendingCr = !r.done && chunk.endsWith('\r') ? '\r' : '';
      if (pendingCr) chunk = chunk.slice(0, -1);
      sawCrlf ||= chunk.includes('\r\n');
      const normalized = chunk.replace(/\r\n/g, '\n');
      // A bounded native insertion is preferable to constructing and assigning one multi-megabyte
      // JavaScript string. The editor is read-only while chunks are committed.
      editor.setRangeText(chunk, chars, chars, 'end');
      const chunkStart = chars;
      chars += normalized.length;
      const pieces = normalized.split('\n');
      bigSourceLines[bigSourceLines.length - 1] += pieces[0];
      let newlineAt = normalized.indexOf('\n');
      for (let i = 1; i < pieces.length; i++) {
        bigLineStarts.push(chunkStart + newlineAt + 1);
        bigSourceLines.push(pieces[i]);
        newlineAt = normalized.indexOf('\n', newlineAt + 1);
      }
      bigTextLength = chars;
      bigRevision++;
      bigColorCache.clear();
      document.documentElement.style.setProperty('--big-lines', String(bigLineStarts.length));
      offset = r.next;
      setStatus(`Opening ${meta.name} — ${Math.min(100, Math.round(offset * 100 / meta.bytes))}%`);
      bigPaintKey = '';
      paintBigEditor();
      await nextPaint();
      if (r.done) break;
    }
    return { crlf: sawCrlf };
  } finally {
    unlockLargeEdit();
  }
}

async function pasteLargeText(text) {
  lockLargeEdit('Pasting large text…');
  try {
    // Enter large mode before inserting. Calling setBigMode after the paste would synchronously
    // index the complete new textarea value, defeating the cooperative pass below.
    setBigMode(true);
    const start = editor.selectionStart, end = editor.selectionEnd;
    editor.setRangeText('', start, end, 'end');
    let at = start;
    for (let i = 0; i < text.length; i += BIG_PASTE_CHUNK) {
      const chunk = text.slice(i, i + BIG_PASTE_CHUNK);
      editor.setRangeText(chunk, at, at, 'end');
      at += chunk.length;
      setStatus(`Pasting — ${Math.min(100, Math.round((i + chunk.length) * 100 / text.length))}%`);
      await nextPaint();
    }
    await indexBigLinesCooperatively(editor.value);
    bigPaintKey = '';
    paintBigEditor();
    editor.setSelectionRange(at, at);
    bigIndexIsCurrent = true;
    bigEdit = null;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: null }));
  } finally {
    unlockLargeEdit();
  }
}

// Native Find in WKWebView remains reliable because the complete source still lives in the
// textarea; reveal a match using the textarea's own scroller instead of the outer small-file one.
function revealLargeSelection() {
  if (!bigMode || editor.selectionStart === editor.selectionEnd) return;
  const line = bigLineAt(editor.selectionStart);
  const lh = parseFloat(getComputedStyle(editor).lineHeight) || 24;
  editor.scrollTop = Math.max(0, line * lh - editor.clientHeight / 3);
  bigPaintKey = '';
  paintBigEditor();
}

window.mdEditorRevealFind = revealLargeSelection;

editor.addEventListener('scroll', () => { if (bigMode) { bigPaintKey = ''; paintBigEditor(); } }, { passive: true });
editor.addEventListener('beforeinput', () => {
  if (!bigMode) return;
  bigEdit = { start: editor.selectionStart, end: editor.selectionEnd, oldLength: editor.value.length };
});
editor.addEventListener('paste', (ev) => {
  const text = ev.clipboardData && ev.clipboardData.getData('text/plain');
  if (!text || text.length < BIG_LIMIT) return;
  ev.preventDefault();
  pasteLargeText(text).catch((err) => setStatus(`Paste failed: ${err.message}`, true));
});