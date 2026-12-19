// static/js/cursor.js

/* Last cursor position per linked file.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   The Rust helper keeps the cache (GET/POST /api/getcursor, /api/setcursor keyed by the absolute
   path), so it survives tab suspension, app relaunch and more than one tab showing the same file.
   An unlinked document has no stable identity, so it is never cached: restoring a position there
   could land in the wrong file. */
'use strict';

let cursorSaveTimer = 0;
let cursorWatcherReady = false;   // false until the current document's cached position has been read
let cursorRestoreToken = 0;

// The file whose position may be cached right now: full path, like the link identity.
function cursorTargetPath() {
  return link && link.kind === 'server' && serverRoot ? fullPath(link.path) : '';
}

// The surface the caret is in: the main editor, or the editable side of Compare.
function cursorView() {
  if (!ed) return null;
  return app.dataset.view === 'compare' && cmp ? cmp.view.b : ed.view;
}

// Stops saving while a document is being replaced, so the reset caret (position 0) cannot overwrite
// the cached position before it has been restored.
function pauseCursorTracking() {
  cursorWatcherReady = false;
  clearTimeout(cursorSaveTimer);
  cursorSaveTimer = 0;
}

// The viewport position: the top visible line block plus how far the viewport is scrolled into it.
// A line anchor survives font-size changes and window resizes better than raw pixels; scroll_top is
// kept as a fallback for entries written before the anchor existed.
function cursorScrollCapture(view) {
  const scroller = view.scrollDOM;
  const top = scroller.scrollTop;
  let line = null, offset = null;
  try {
    const paddingTop = view.documentPadding ? view.documentPadding.top : 0;
    const block = view.lineBlockAtHeight(Math.max(0, top - paddingTop));
    if (block) {
      line = view.state.doc.lineAt(block.from).number - 1;
      offset = top - (paddingTop + block.top);
    }
  } catch (e) { /* raw scrollTop is still usable */ }
  return { scroll_top: top, scroll_line: line, scroll_offset: offset };
}

function cursorScrollTarget(view, cached) {
  if (!view || !cached) return null;
  let top = null;
  if (typeof cached.scroll_line === 'number' && Number.isFinite(cached.scroll_line)) {
    try {
      const doc = view.state.doc;
      const lineNo = Math.min(doc.lines, Math.max(1, Math.floor(cached.scroll_line) + 1));
      const line = doc.line(lineNo);
      const paddingTop = view.documentPadding ? view.documentPadding.top : 0;
      const block = view.lineBlockAt(line.from);
      const offset = typeof cached.scroll_offset === 'number' && Number.isFinite(cached.scroll_offset)
        ? cached.scroll_offset
        : 0;
      top = paddingTop + block.top + offset;
    } catch (e) { top = null; }
  }
  if (top === null && typeof cached.scroll_top === 'number' && Number.isFinite(cached.scroll_top)) {
    top = cached.scroll_top;
  }
  if (top === null) return null;
  const scroller = view.scrollDOM;
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return Math.min(max, Math.max(0, top));
}

function restoreCursorScroll(view, cached) {
  const top = cursorScrollTarget(view, cached);
  if (top === null) return false;
  view.scrollDOM.scrollTop = top;
  return true;
}

function cursorCapture() {
  const path = cursorTargetPath();
  const view = cursorView();
  if (!path || !view) return null;
  const sel = view.state.selection.main;
  return { path, pos: sel.head, anchor: sel.anchor, ...cursorScrollCapture(view) };
}

function saveCursorNow() {
  clearTimeout(cursorSaveTimer);
  cursorSaveTimer = 0;
  if (!cursorWatcherReady) return Promise.resolve();
  const c = cursorCapture();
  if (!c) return Promise.resolve();
  // Best effort: a failed cache write must never disturb editing. `keepalive` lets the request from
  // mdEditorFlush/pagehide finish even if Sturdy Editor.app tears this page down right after.
  try {
    return fetch('/api/setcursor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MD-Editor': '1' },
      body: JSON.stringify(c),
      keepalive: true,
    }).catch(() => {});
  } catch (err) {
    return Promise.resolve();
  }
}

function scheduleCursorSave() {
  if (!cursorWatcherReady) return;
  clearTimeout(cursorSaveTimer);
  cursorSaveTimer = setTimeout(saveCursorNow, 400);
}

function clampCursor(doc, n) {
  n = Number(n);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(doc.length, Math.floor(n)));
}

function applyCursorToView(view, pos, anchor, scroll = true) {
  const doc = view.state.doc;
  const head = clampCursor(doc, pos);
  const from = anchor === null || anchor === undefined ? head : clampCursor(doc, anchor);
  const spec = { selection: { anchor: from, head } };
  if (scroll) spec.scrollIntoView = true;
  view.dispatch(spec);
}

// Scrolling without moving the caret must update the cached viewport too.
function watchCursorScroll(view) {
  if (!view || !view.scrollDOM) return;
  view.scrollDOM.addEventListener('scroll', () => scheduleCursorSave(), { passive: true });
}

// Focus the surface the user edits: the main editor (Edit/Split) or the editable side of Compare.
// Preview has no editable surface, so leave focus alone there.
function focusActiveEditor() {
  if (!ed) return;
  if (app.dataset.view === 'compare') {
    if (cmp) cmp.focusModified();
    return;
  }
  if (app.dataset.view === 'preview') return;
  ed.focus();
}

// Reads the cached position for the current link, puts the caret/selection there and focuses the
// editor. Called after a tab is (re)built and after a document is loaded into this tab. Even
// without a cached position (new/unlinked file) the editor is focused so typing works immediately.
async function restoreCursorPosition() {
  if (!ed || !docReady) return false;
  const path = cursorTargetPath();
  const token = ++cursorRestoreToken;
  pauseCursorTracking();
  let cached = null;
  if (path) {
    try { cached = await api('/api/getcursor', { path }, 4000); } catch (err) { cached = null; }
  }
  if (token !== cursorRestoreToken) return false;
  if (path !== cursorTargetPath()) return false;
  cursorWatcherReady = true;
  const hasPos = !!cached && typeof cached.pos === 'number';
  const hasScroll = !!cached && (
    (typeof cached.scroll_line === 'number' && Number.isFinite(cached.scroll_line)) ||
    (typeof cached.scroll_top === 'number' && Number.isFinite(cached.scroll_top))
  );
  let applied = null;

  const apply = () => {
    if (hasPos) {
      const doc = ed.view.state.doc;
      const head = clampCursor(doc, cached.pos);
      const from = cached.anchor === null || cached.anchor === undefined
        ? head
        : clampCursor(doc, cached.anchor);
      // With a cached viewport, restore the caret without scrolling to it: the user may have
      // deliberately scrolled away from the caret before closing the file.
      const scroll = !hasScroll;
      applyCursorToView(ed.view, head, from, scroll);
      if (cmp && app.dataset.view === 'compare') applyCursorToView(cmp.view.b, head, from, scroll);
      applied = { head, from };
    }
    focusActiveEditor();
    if (hasScroll) restoreCursorScroll(cursorView(), cached);
  };
  apply();
  // The first focus can happen before WebKit has laid the page out; restore the viewport again on
  // the next frame so a resumed tab opens at the remembered line, not at the top. Only touch the
  // selection if it is still the restored one: a click or key in the meantime must win.
  requestAnimationFrame(() => {
    if (token !== cursorRestoreToken || path !== cursorTargetPath()) return;
    if (applied) {
      const active = app.dataset.view === 'compare' && cmp ? cmp.view.b : ed.view;
      const sel = active.state.selection.main;
      if (sel.head === applied.head && sel.anchor === applied.from) {
        const scroll = !hasScroll;
        applyCursorToView(ed.view, applied.head, applied.from, scroll);
        if (cmp && app.dataset.view === 'compare') applyCursorToView(cmp.view.b, applied.head, applied.from, scroll);
      }
    }
    const ae = document.activeElement;
    if (!ae || ae === document.body || ae === ed.view.contentDOM ||
        (cmp && ae === cmp.view.b.contentDOM)) {
      focusActiveEditor();
    }
    if (hasScroll) restoreCursorScroll(cursorView(), cached);
  });
  return hasPos;
}

// Track caret/selection moves. Typing also reports through documentEdited(), which calls
// scheduleCursorSave() (editor.js); this covers clicks and arrow keys.
document.addEventListener('selectionchange', () => {
  const view = cursorView();
  if (view && view.hasFocus) scheduleCursorSave();
});

// Suspension / closing the page: try to flush the last position before the web process goes away.
window.addEventListener('pagehide', saveCursorNow);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveCursorNow();
});

// Called by Sturdy Editor.app before a tab is closed, so a cursor move made just before Cmd+W is
// not lost with the debounce timer.
window.mdEditorSaveCursor = () => saveCursorNow();
