// static/js/editor.js

/* The CodeMirror 6 editor: creation, stats, autosave, editing helpers, keyboard, line numbers.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Copy buttons ---------- */
function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  }
  return Promise.resolve(legacyCopy(text));
}
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) { /* ignore */ }
  ta.remove();
}
preview.addEventListener('click', (e) => {
  const btn = e.target.closest('.copy');
  if (!btn) return;
  const code = btn.closest('.codeblock').querySelector('code');
  copyText(code.textContent).then(() => {
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
  });
});

/* ---------- Stats & autosave ---------- */
let statsSeq = 0, statsCtl = null, statsTimer = 0;
function paintStats(words, chars, lines) {
  animateStatusResize(() => {
    statsEl.innerHTML = `<span><b>${words.toLocaleString()}</b> words</span><span class="sep" aria-hidden="true"></span><span><b>${chars.toLocaleString()}</b> chars</span><span class="sep" aria-hidden="true"></span><span><b>${lines.toLocaleString()}</b> lines</span>`;
  });
}
function localWords() {
  const text = ed.view.state.doc.toString();
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}
function scheduleStats() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(updateStats, 1000);
}
async function updateStats() {
  if (!ed) return;
  const doc = ed.view.state.doc;
  const chars = doc.length;
  const lines = doc.lines;
  if (hugeMode && !serverRoot) {
    // counting words locally would serialize the whole document; the helper does it when present
    animateStatusResize(() => {
      statsEl.innerHTML = `<span><b>${chars.toLocaleString()}</b> chars</span><span class="sep" aria-hidden="true"></span><span><b>${lines.toLocaleString()}</b> lines</span>`;
    });
    return;
  }
  if (!serverRoot || !docSession) {
    // no helper, or no session yet (a fresh document opens its session at the first edit)
    paintStats(localWords(), chars, lines);
    return;
  }
  const seq = ++statsSeq;
  if (statsCtl) statsCtl.abort();
  const ctl = statsCtl = new AbortController();
  try {
    // counted on the helper, from the mirror — no doc.toString() on the main thread
    const r = await api('/api/doc/stats', { client: clientId() }, 5000, ctl);
    if (seq === statsSeq) paintStats(r.words, chars, lines);
  } catch (err) {
    // A transient helper failure must never blank the status line; count locally for this tick.
    if (seq === statsSeq) paintStats(localWords(), chars, lines);
  } finally {
    if (statsCtl === ctl) statsCtl = null;
  }
}

let saveTimer = 0;
let cacheChaseTimer = 0;
// The chip chase is a short "the cache write just happened" flash, not a typing animation:
// continuous typing keeps resetting saveTimer, so it only shows once the debounced write runs.
const CACHE_CHASE_MS = 500;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // With the helper, the journal on the helper side IS the draft (durable per keystroke):
    // only the tiny keys are cached here. localStorage synchronously copies strings into
    // WebKit's storage process, so a multi-MB document must never go through it.
    let docOk = true;
    if (serverMode()) {
      store.set(KEYS.doc, '');
      store.set(KEYS.docOf, '');
    } else if (docReady) {
      docOk = hugeMode ? store.set(KEYS.doc, '') : store.set(KEYS.doc, ed.getValue());
      docOk = docOk && store.set(KEYS.docOf, linkId());
    }
    const ok = docOk && store.set(KEYS.name, nameInput.value);
    cacheMsg = ok ? 'Cached ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Cache unavailable';
    renderStatus();
    if (ok) {
      setLinkChase(true);
      clearTimeout(cacheChaseTimer);
      cacheChaseTimer = setTimeout(() => setLinkChase(false), CACHE_CHASE_MS);
    }
  }, 1500);
}

let dirtyCheckTimer = 0;
function scheduleDirtyCheck() {
  clearTimeout(dirtyCheckTimer);
  dirtyCheckTimer = setTimeout(async () => {
    if (!serverRoot) {
      // Unsaved = differs from the file on disk (baseline); without a known disk copy any edit counts.
      const d = hugeMode ? true : (link && baseline !== null ? lfText(ed.getValue()) !== baseline : true);
      if (d !== dirty) { dirty = d; showLink(); }
      return;
    }
    try {
      // Unsaved = the mirror differs from the flushed baseline — content-compared on the helper,
      // so undoing back to the original clears it. No whole-document work on the main thread.
      if (!docSession) return;   // a fresh document has no session until the first edit
      const r = await api('/api/doc/dirty', { client: clientId() }, 5000);
      if (typeof r.dirty === 'boolean' && r.dirty !== dirty) { dirty = r.dirty; showLink(); }
    } catch (err) { /* keep the current state */ }
  }, 1000);
}

// One pipeline for every document change, wherever it was typed (the editor or the editable side of
// Compare — the mirror in compare.js replays compare edits through the main editor's onChange).
function documentEdited(info) {
  // Never feed edits from a placeholder/old document into a session that is still loading the
  // real one (the load replaces the editor content anyway).
  if (!docReady) return;
  // Typing must not wait on a full-document comparison: mark Unsaved now and do the exact
  // "back to clean" check once the user pauses.
  if (!dirty) { dirty = true; showLink(); }
  // Durability is immediate: the delta goes out now (composed with anything still waiting),
  // and the helper fsyncs it to the journal before acking. No timer sits between a keystroke
  // and durable storage.
  if (serverMode() && info && info.update && info.update.changes) {
    sendDelta(info.update.changes, info.documentLength);
  }
  scheduleRender();
  scheduleSave();
  scheduleStats();
  scheduleCursorSave();
  scheduleDirtyCheck();
}

const fitName = () => { nameInput.style.width = Math.max(6, nameInput.value.length + 1) + 'ch'; };
// WebKit on macOS ignores the autocapitalize attribute (iOS-only), so do sentence-case by hand.
// Registered before the handler below so the corrected value is what gets saved/compared.
nameInput.addEventListener('input', (e) => {
  if (e.inputType !== 'insertText' || !/^\p{Ll}$/u.test(e.data || '')) return;
  const pos = nameInput.selectionStart;
  if (pos === null || pos !== nameInput.selectionEnd) return;
  const before = nameInput.value.slice(0, pos - 1);
  if (before === '' || /[.!?]\s+$/.test(before)) {
    nameInput.setRangeText(e.data.toLocaleUpperCase(), pos - 1, pos, 'end');
  }
});
nameInput.addEventListener('input', () => {
  fitName();
  updateTitle();
  scheduleSave();
  // Live ✓ / ✗ state. Typing NEVER unlinks the document: the link only moves when the user
  // presses the green check (see commitRename in link.js).
  scheduleRenameCheck();
});
nameInput.addEventListener('focus', () => {
  // Keep the baseline from the first edit: clicking outside no longer cancels, so refocusing a
  // changed field must not treat the typed name as the new "original".
  if (!renameChanged()) renameOriginal = nameInput.value;
  scheduleRenameCheck();
});
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
  else if (e.key === 'Escape') { e.preventDefault(); cancelRename(); }
});

/* ---------- The CodeMirror 6 editor ----------
   Created once, at boot (app.js calls createEditorNow() after the vendor bundle is ready). Syntax
   colouring (including the custom log language), undo/redo history, native spellcheck and the macOS
   inline writing suggestions are all provided by the wrapper — the app only adds its Markdown
   habits below. `ed` is declared in util.js so every file can use it at call time. */
function createEditorNow() {
  if (ed) return true;
  if (!window.CM6) {
    // The bundle is an ES module: it cannot load from file:// (WebKit blocks module fetches
    // without a server). Say so on the page instead of dying on a ReferenceError.
    panel('The editor could not start', [
      'vendor/codemirror6.js did not load. This page must be served by the md-editor server: ' +
      'browsers block ES modules on file:// pages, and the server is what serves the bundle.',
    ], [['OK', closePanel, true]]);
    return false;
  }
  ed = CM6.createEditor({
    parent: edHost,
    doc: '',
    filename: 'untitled.md',
    theme: 'app',            // every colour is a CSS variable in style.css: light/dark switch with no JS
    lineNumbers: false,      // off by default; the toolbar button restores the per-tab choice below
    lineWrapping: true,      // the old textarea wrapped (Compare keeps its rows unwrapped on its own)
    placeholder: 'Write Markdown here…',
    onChange: (info) => {
      if (info.programmatic) return;   // our own setValue() sync, not a user edit
      documentEdited(info);
    },
    onSelectionChange: () => {
      if (typeof scheduleCursorSave === 'function') scheduleCursorSave();
    },
    // Tab is left unconsumed when a native inline suggestion is plausible, so WebKit can accept it with
    // Tab; if nothing is accepted, focus falls through to #tabSink and suggest.js indents instead.
    nativeTab: (view) => likelySuggestion(view),
    keybindings: editorKeybindings(),
    onLinkClick: (target) => openLinkTarget(target),
  });
  if (typeof watchCursorScroll === 'function') watchCursorScroll(ed.view);

  // Undo/redo from the macOS Edit menu arrive as beforeinput events on the editable surface, exactly
  // like they did on the textarea (CodeMirror itself does not handle these two input types).
  ed.view.contentDOM.addEventListener('beforeinput', (ev) => {
    if (ev.inputType === 'historyUndo') { ev.preventDefault(); ed.undo(); }
    else if (ev.inputType === 'historyRedo') { ev.preventDefault(); ed.redo(); }
  });
  // Clicking the Edit pane outside the CodeMirror content (padding/empty area) should still put
  // the caret in the editor so the user can type right away.
  const editPane = document.querySelector('.pane-edit');
  if (editPane) editPane.addEventListener('mousedown', (ev) => {
    if (app.dataset.view === 'compare' || app.dataset.view === 'preview') return;
    if (ev.target instanceof Element && ev.target.closest('.cm-editor')) return;
    ev.preventDefault();
    ed.focus();
  });
  setLineNumbers(lineNumbersOn(), false);   // restore the per-tab choice at boot
  return true;
}

/* ---------- Line numbers toggle (cached per tab, default off) ---------- */
const linesBtn = $('#btnLines');
function lineNumbersOn() { return store.get(KEYS.lineno) === '1'; }
function setLineNumbers(on, persist) {
  ed.setLineNumbers(!!on);
  if (cmp) cmp.setLineNumbers(!!on);   // both Compare panes follow the same toolbar toggle
  linesBtn.setAttribute('aria-pressed', String(!!on));
  linesBtn.title = on ? 'Hide line numbers' : 'Show line numbers';
  if (persist) store.set(KEYS.lineno, on ? '1' : '0');
}
linesBtn.addEventListener('click', () => setLineNumbers(!lineNumbersOn(), true));

/* ---------- Editing helpers ----------
   Every helper takes the view it should act on, so the shortcuts work identically in the main editor
   and in the editable side of Compare (both get the same keybindings). */
function replaceRange(view, from, to, insert, anchor, head) {
  view.dispatch({
    changes: { from, to, insert },
    ...(anchor === undefined ? {} : { selection: { anchor, head: head === undefined ? anchor : head } }),
    scrollIntoView: true,
  });
}

function wrapSelection(view, before, after, placeholder) {
  const r = view.state.selection.main;
  const sel = view.state.sliceDoc(r.from, r.to) || placeholder;
  replaceRange(view, r.from, r.to, before + sel + after,
    r.from + before.length, r.from + before.length + sel.length);
}

function insertLink(view) {
  const r = view.state.selection.main;
  const sel = view.state.sliceDoc(r.from, r.to) || 'link text';
  const urlStart = r.from + sel.length + 3;
  replaceRange(view, r.from, r.to, `[${sel}](url)`, urlStart, urlStart + 3);
}

// The toolbar fence select and the shortcuts both aim at whatever surface is being edited.
function activeEditorView() {
  return (app.dataset.view === 'compare' && cmp) ? cmp.view.b : ed.view;
}

function insertFence(lang, view) {
  view = view || activeEditorView();
  const doc = view.state.doc;
  const r = view.state.selection.main;
  const sel = doc.sliceString(r.from, r.to);
  const atLineStart = r.from === 0 || doc.sliceString(r.from - 1, r.from) === '\n';
  const lead = atLineStart ? '' : '\n';
  const tag = lang === 'plain' ? '' : lang;
  const open = `${lead}${FENCE}${tag}\n`;
  const close = `\n${FENCE}\n`;
  const caret = r.from + open.length;
  replaceRange(view, r.from, r.to, open + sel + close, caret, caret + sel.length);
}

/* Tab / Shift+Tab: two spaces per level, whole lines for a multi-line selection — exactly what the
   textarea build did. No explicit selection is given, so CodeMirror maps the existing selection(s)
   through the changes and multiple cursors keep working. */
function indentSelection(view, outdent) {
  const state = view.state;
  const sel = state.selection;
  const multi = sel.ranges.some((r) => !r.empty && state.sliceDoc(r.from, r.to).includes('\n'));

  if (!outdent && !multi) {
    // caret or single-line selection: two spaces at the caret (typing over the selection, as before).
    // Place each caret after the inserted spaces explicitly: mapping with the default assoc (-1)
    // would leave it before them, so Tab would add spaces without the cursor following.
    const EditorSelection = sel.constructor;
    const { changes, selection } = state.changeByRange((range) => ({
      changes: { from: range.from, to: range.to, insert: '  ' },
      range: EditorSelection.cursor(range.from + 2),
    }));
    view.dispatch({ changes, selection, scrollIntoView: true });
    return;
  }

  const changes = [];
  const seen = new Set();
  for (const range of sel.ranges) {
    const firstLine = state.doc.lineAt(Math.min(range.from, range.to)).number;
    const lastLine = state.doc.lineAt(Math.max(range.from, range.to)).number;
    for (let n = firstLine; n <= lastLine; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      if (!outdent) changes.push({ from: line.from, insert: '  ' });
      else {
        const m = /^( {1,2}|\t)/.exec(line.text);
        if (m) changes.push({ from: line.from, to: line.from + m[0].length });
      }
    }
  }
  if (changes.length) {
    const changeSet = state.changes(changes);
    // Map with assoc 1 so cursors move with the inserted/removed indentation instead of staying
    // before the spaces.
    view.dispatch({
      changes: changeSet,
      selection: state.selection.map(changeSet, 1),
      scrollIntoView: true,
    });
  }
}

function insideFence(stateOrView, pos) {
  if (codeLang) return false;   // code files have no Markdown fences to find
  if (!window.CM6 || typeof CM6.isInFencedCode !== 'function') return false;
  return CM6.isInFencedCode(stateOrView, pos);
}

// Enter continues a Markdown list; returns false (default newline) everywhere else.
function continueList(view) {
  if (codeLang) return false;
  const sel = view.state.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return false;
  const doc = view.state.doc;
  const pos = sel.main.head;
  if (insideFence(view.state, pos)) return false;
  const line = doc.lineAt(pos);
  if (pos !== line.to) return false; // only when the caret is at the end of the line

  const m = /^(\s*)([-*+]|\d+[.)])\s(\[[ xX]\]\s)?/.exec(line.text);
  if (!m) return false;

  const [whole, indent, marker, task] = m;
  // Empty item: end the list
  if (whole.length === line.text.length) {
    replaceRange(view, line.from, line.to, '', line.from);
    return true;
  }
  let next = marker;
  const num = /^(\d+)([.)])$/.exec(marker);
  if (num) next = (parseInt(num[1], 10) + 1) + num[2];
  const text = '\n' + indent + next + ' ' + (task ? '[ ] ' : '');
  replaceRange(view, pos, pos, text, pos + text.length);
  return true;
}

/* The shortcuts, shared by the main editor and the editable side of Compare (compare.js appends its
   undo/redo pair on top of these). Undo/redo themselves are the wrapper's built-in history keymap. */
function editorKeybindings() {
  return [
    {
      key: 'Tab',
      // A visible inline suggestion is accepted with Tab, so the key is only consumed when it should indent
      run: (view) => { if (likelySuggestion(view)) { armTabProbe(); return false; } indentSelection(view, false); return true; },
      shift: (view) => { indentSelection(view, true); return true; },
    },
    { key: 'Mod-b', run: (view) => { if (codeLang) return false; wrapSelection(view, '**', '**', 'bold'); return true; } },
    { key: 'Mod-i', run: (view) => { if (codeLang) return false; wrapSelection(view, '*', '*', 'italic'); return true; } },
    { key: 'Mod-e', run: (view) => { if (codeLang) return false; wrapSelection(view, '`', '`', 'code'); return true; } },
    { key: 'Mod-k', run: (view) => { if (codeLang) return false; insertLink(view); return true; } },
    { key: 'Enter', run: continueList },
  ];
}

/* ---------- Font size zoom (⌘+ / ⌘−) ----------
   Handled at the window level so it works wherever focus is (editor, Compare, preview, file name).
   ⌘= is accepted as zoom in too: on a US keyboard ⌘+ is really ⇧⌘=.

   CodeMirror only observes its scroll element's size, not a CSS-variable font change, so without
   an explicit measure its height map and drawn caret stay at the old line height. We capture the
   caret's screen position before the change, remeasure every live view, then put the caret back
   at the same screen position. Multiple key presses within one frame share the first anchor. */
let fontSizeSyncFrame = 0;
let fontSizeAnchor = null;

function editorViewsForFontSize() {
  const views = [];
  if (ed && ed.view) views.push(ed.view);
  if (cmp && cmp.view) {
    if (cmp.view.a) views.push(cmp.view.a);
    if (cmp.view.b) views.push(cmp.view.b);
  }
  return views;
}

function viewCaretScreenTop(view) {
  const head = view.state.selection.main.head;
  try {
    const coords = view.coordsAtPos(head);
    if (coords) return coords.top;
  } catch (e) { /* fall back to the line block */ }
  try {
    return view.documentTop + view.lineBlockAt(head).top;
  } catch (e) {
    return null;
  }
}

function capturePreviewScrollAnchor() {
  if (!previewPane || !preview || previewPane.clientHeight <= 0) return null;
  const paneRect = previewPane.getBoundingClientRect();
  for (const el of preview.children) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > paneRect.top + 1) {
      return { el, offset: rect.top - paneRect.top };
    }
  }
  return null;
}

function restorePreviewScrollAnchor(anchor) {
  if (!anchor || !anchor.el || !anchor.el.isConnected || !previewPane) return;
  const paneRect = previewPane.getBoundingClientRect();
  const rect = anchor.el.getBoundingClientRect();
  const delta = (rect.top - paneRect.top) - anchor.offset;
  if (Math.abs(delta) > 0.5) previewPane.scrollTop += delta;
}

function beforeFontSizeChange() {
  if (fontSizeSyncFrame) return fontSizeAnchor;   // coalesce rapid repeats into one anchor
  const views = [];
  for (const view of editorViewsForFontSize()) {
    if (!view || !view.dom || !view.dom.isConnected) continue;
    const rect = view.scrollDOM.getBoundingClientRect();
    if (rect.height <= 0 || rect.width <= 0) continue;
    const top = viewCaretScreenTop(view);
    const visible = top !== null && top >= rect.top - 1 && top <= rect.bottom + 1;
    views.push({ view, caretOffsetY: visible ? top - rect.top : null });
  }
  fontSizeAnchor = { views, preview: capturePreviewScrollAnchor() };
  return fontSizeAnchor;
}

function afterFontSizeChange(_fs, anchor) {
  for (const view of editorViewsForFontSize()) {
    if (view && view.dom && view.dom.isConnected) view.requestMeasure();
  }
  if (fontSizeSyncFrame) return;
  fontSizeSyncFrame = requestAnimationFrame(() => {
    fontSizeSyncFrame = 0;
    const current = fontSizeAnchor;
    fontSizeAnchor = null;
    if (!current) return;
    for (const item of current.views || []) {
      const view = item.view;
      if (!view || !view.dom || !view.dom.isConnected || item.caretOffsetY === null) continue;
      const rect = view.scrollDOM.getBoundingClientRect();
      if (rect.height <= 0) continue;
      const top = viewCaretScreenTop(view);
      if (top === null) continue;
      const delta = (top - rect.top) - item.caretOffsetY;
      if (Math.abs(delta) > 0.5) view.scrollDOM.scrollTop += delta;
    }
    if (typeof markWideBlocks === 'function') markWideBlocks();
    restorePreviewScrollAnchor(current.preview);
  });
}

window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  let delta = 0;
  if (e.key === '+' || e.key === '=') delta = 1;
  else if (e.key === '-' || e.key === '_') delta = -1;
  if (!delta) return;
  e.preventDefault();
  e.stopPropagation();
  zoomFontSize(delta);
}, true);

/* ---------- Undo/Redo requested by Sturdy Editor.app ----------
   WebKit's own undo stack stays empty because CodeMirror applies every edit itself. macOS still
   swallows ⌘Z for the (disabled) Edit > Undo item before the page ever sees it, so the editor's
   keymap never runs until the page has been clicked. The app therefore routes ⌘Z / ⌘⇧Z (and the
   Edit menu) here, where the editor's own history is the one that counts. */
window.mdEditorUndo = () => {
  const ae = document.activeElement;
  // The file-name field keeps its own (native) undo history.
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
    try { return document.execCommand('undo'); } catch (e) { return false; }
  }
  if (app.dataset.view === 'compare' && cmp) return undoFromCompare();
  return !!(ed && ed.undo());
};
window.mdEditorRedo = () => {
  const ae = document.activeElement;
  if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
    try { return document.execCommand('redo'); } catch (e) { return false; }
  }
  if (app.dataset.view === 'compare' && cmp) return redoFromCompare();
  return !!(ed && ed.redo());
};

fenceSelect.addEventListener('change', () => {
  if (fenceSelect.value) insertFence(fenceSelect.value);
  fenceSelect.value = '';
});

/* ---------- Small bridge for the other files ---------- */
// The one element that scrolls the editor (CodeMirror keeps it across loadDocument calls).
function editorScroller() { return ed.view.dom.querySelector('.cm-scroller'); }
function resetScroll() { const s = editorScroller(); if (s) s.scrollTop = 0; }
