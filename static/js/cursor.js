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

function cursorCapture() {
  const path = cursorTargetPath();
  const view = cursorView();
  if (!path || !view) return null;
  const sel = view.state.selection.main;
  return { path, pos: sel.head, anchor: sel.anchor };
}

function saveCursorNow() {
  clearTimeout(cursorSaveTimer);
  cursorSaveTimer = 0;
  if (!cursorWatcherReady) return;
  const c = cursorCapture();
  if (!c) return;
  // Best effort: a failed cache write must never disturb editing. `keepalive` lets the request from
  // mdEditorFlush/pagehide finish even if Sturdy Editor.app tears this page down right after.
  try {
    fetch('/api/setcursor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MD-Editor': '1' },
      body: JSON.stringify(c),
      keepalive: true,
    }).catch(() => {});
  } catch (err) { /* ignore */ }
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

function applyCursorToView(view, pos, anchor) {
  const doc = view.state.doc;
  const head = clampCursor(doc, pos);
  const from = anchor === null || anchor === undefined ? head : clampCursor(doc, anchor);
  view.dispatch({ selection: { anchor: from, head }, scrollIntoView: true });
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

  const apply = () => {
    if (hasPos) {
      applyCursorToView(ed.view, cached.pos, cached.anchor);
      if (cmp && app.dataset.view === 'compare') applyCursorToView(cmp.view.b, cached.pos, cached.anchor);
    }
    focusActiveEditor();
  };
  apply();
  // The first focus can happen before WebKit has laid the page out; scroll to the caret again on the
  // next frame so a resumed tab opens at the remembered line, not at the top.
  requestAnimationFrame(() => {
    if (token !== cursorRestoreToken || path !== cursorTargetPath()) return;
    apply();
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
