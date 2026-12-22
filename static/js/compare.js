// static/js/compare.js

/* View modes, Compare via @codemirror/merge, scroll sync.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   Compare used to be hand-rolled: a server diff (/api/diff), diff bars over the editor (#dl/#dlin),
   a line map for scroll sync and a coloured copy of the original. All of that is the wrapper's
   createCompareView() now — your editable text on the left with change bars, the file on disk
   read-only on the right, both sides locked together by @codemirror/merge itself. Edits made while
   comparing are mirrored into the main editor (which keeps the single undo history, autosave, stats
   and dirty state), so every other view and the save path keep working exactly as before. */
'use strict';

/* ---------- View mode ----------
   Markdown: Edit | Split | Compare | Preview.  Code files: Edit | Compare.
   The choice is remembered per file type. Compare needs a file on disk (a linked document) and the
   server, because the original has to be read from disk. */
const VIEWS_MD = ['edit', 'split', 'compare', 'preview'];
const VIEWS_CODE = ['edit', 'compare'];
const compareBtn = document.querySelector('.seg button[data-view="compare"]');
const viewSeg = document.querySelector('.seg');
const viewThumb = viewSeg ? viewSeg.querySelector('.thumb') : null;
function placeViewThumb() {
  if (!viewSeg || !viewThumb) return;
  const active = viewSeg.querySelector('button[aria-pressed="true"]');
  if (!active || !active.offsetWidth) {
    viewThumb.style.width = '0px';
    return;
  }
  viewThumb.style.width = active.offsetWidth + 'px';
  viewThumb.style.transform = `translateX(${active.offsetLeft - 4}px)`;
}
if (viewThumb) {
  window.addEventListener('resize', placeViewThumb);
  if (window.ResizeObserver) new ResizeObserver(placeViewThumb).observe(viewSeg);
  else window.addEventListener('load', placeViewThumb);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(placeViewThumb);
  placeViewThumb();
}
const viewKey = () => KEYS.view + (codeLang ? '.code' : '');
const defaultView = () => (codeLang || matchMedia('(max-width: 820px)').matches ? 'edit' : 'split');
let wanted = '';          // the user's choice; kept while Compare is unavailable (e.g. before the link is restored)
let baseline = null;      // the file as it is on disk (LF); null = not read yet
let baselineMtime = null; // server tag for baseline
let compareBuilt = null;  // { original, modified } the mounted compare view was built from
let compareToken = 0;     // invalidates an async worker diff that resolved late
let compareComputing = false;
const LARGE_DIFF = 200000;   // combined characters above which the helper diffs (the worker does the rest)

const compareOk = () => !!(link && serverRoot);
function validView(v) {
  if (!(codeLang ? VIEWS_CODE : VIEWS_MD).includes(v)) v = defaultView();
  if (v === 'compare' && !compareOk()) v = codeLang ? 'edit' : 'split';
  return v;
}

async function readDisk() {
  if (link) {
    // With a live session the helper holds the flushed baseline — exactly what /api/doc/diff
    // compares against — so Compare never re-reads the file or normalizes it here.
    if (serverRoot && docSession && docSession.alive) {
      const chunks = [];
      let offset = 0;
      while (true) {
        const part = await api('/api/doc/baseline', { client: clientId(), offset, length: BIG_CHUNK }, 15000);
        if (typeof part.next !== 'number' || (part.next <= offset && !part.done)) {
          throw new Error('The helper returned an invalid baseline chunk');
        }
        chunks.push(part.content || '');
        offset = part.next;
        if (part.done) break;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return { text: chunks.join(''), mtime: null, readonly: false, reason: '' };
    }
    // A large original is read with the same chunked /api/readrange reader the editor open uses.
    const meta = await api('/api/filemeta', { path: link.path }, 8000);
    if (meta.bytes > MAX_NATIVE_FILE_SIZE) {
      let offset = 0, pendingCr = '';
      let readonly = !!meta.readonly, reason = meta.reason || '';
      const chunks = [];
      while (offset < meta.bytes) {
        const part = await api('/api/readrange', { path: link.path, offset, length: BIG_CHUNK }, 15000);
        if (part.readonly) { readonly = true; reason ||= part.reason || ''; }
        let chunk = pendingCr + (part.content || '');
        pendingCr = !part.done && chunk.endsWith('\r') ? '\r' : '';
        if (pendingCr) chunk = chunk.slice(0, -1);
        chunks.push(chunk.replace(/\r\n/g, '\n'));
        offset = part.next;
        if (part.done) break;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return { text: lfText(chunks.join('')), mtime: meta.mtime || null, readonly, reason };
    }
  }
  const r = await api('/api/read', { path: link.path }, 8000);
  return {
    text: lfText(r.content),
    mtime: r.mtime || null,
    readonly: !!r.readonly,
    reason: r.reason || '',
  };
}

async function ensureBaseline() {
  if (baseline !== null) return true;
  try {
    // The session's flushed baseline must match the disk copy the panes are about to show
    // (the server-side diff compares against it).
    if (serverRoot) await resyncDocSession();
    const disk = await readDisk();
    baseline = disk.text;
    baselineMtime = disk.mtime;
    if (disk.readonly) setDocReadonly(true, disk.reason);
    return true;
  } catch (err) { setStatus(`Compare: could not read the file on disk: ${err.message}`, true); return false; }
}
function setBaseline(text, mtime = null) {
  baseline = text;
  baselineMtime = mtime;
  if (app.dataset.view === 'compare') refreshCompare();
}

/* A Save writes the session mirror. syncSessionForSave() has already acked every edit, so the
   editor holds exactly that text. Compare must take it as its new baseline directly: setting the
   baseline to null made the save path re-read the file (reopening the session) and, when the
   rebuild path ran, paint `baseline || ''` — an empty original pane.
   Outside Compare the baseline stays unknown (null) and is read lazily when Compare is opened;
   serializing a huge document for a view that is not visible is not worth it. */
function captureSavedText() {
  return app.dataset.view === 'compare' ? lfText(ed.getValue()) : null;
}
function installSavedBaseline(saved, mtime = null) {
  // Compare may have been opened while the write was in flight: the current text is then the
  // best copy of the mirror (a keystroke since the write is a new edit and shows as a diff).
  baseline = saved !== null ? saved : (app.dataset.view === 'compare' ? lfText(ed.getValue()) : null);
  baselineMtime = mtime;
  if (app.dataset.view === 'compare') refreshCompare();
}

function applyView(v, syncCompare = true) {
  const prevView = app.dataset.view;
  app.dataset.view = v;
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  placeViewThumb();
  if (v === 'compare') {
    if (!cmp && !compareComputing) mountCompare();
    refreshCompare();
    if (cmp) {
      const sel = ed.view.state.selection.main;
      applyCursorToView(cmp.view.b, sel.head, sel.anchor);
      cmp.focusModified();   // the editable side takes over from the (hidden) main editor
    }
  } else {
    // Safety net when leaving Compare: keep the main editor in step with edits made there.
    // Skipped while a large file is loading (the editor already holds the new document, while
    // the compare panes still hold the previous one). Only copy the Compare caret when we are
    // actually leaving Compare — otherwise a stale Compare pane would overwrite the main caret
    // when switching between Edit / Split / Preview.
    const leavingCompare = prevView === 'compare' && cmp;
    const sel = leavingCompare ? cmp.view.b.state.selection.main : null;
    // Both sides are CodeMirror Text: eq() compares content without materializing either document.
    if (syncCompare && leavingCompare && !cmp.view.b.state.doc.eq(ed.view.state.doc)) {
      ed.setValue(cmp.getModifiedValue());
      if (serverRoot && docSession) {
        deltaBaseUnknown = true;
        pumpDelta();
      }
    }
    if (sel) applyCursorToView(ed.view, sel.head, sel.anchor);
    if (v === 'edit' || v === 'split') ed.focus();
    // The preview was kept up to date only while visible; catch up once when it is shown again.
    // A pending anchor from Edit/Compare is applied as soon as the preview becomes visible.
    if (v === 'split' || v === 'preview') {
      if (pendingPreviewAnchor) {
        const anchor = pendingPreviewAnchor;
        pendingPreviewAnchor = null;
        applyPreviewAnchor(anchor);
      } else if (previewStale) {
        render();
      }
    }
  }
  if (typeof markWideBlocks === 'function') markWideBlocks();
}
async function setView(view, persist = true) {
  if (persist) { wanted = view; store.set(viewKey(), view); }
  if (!docReady) return;   // boot/loading: wanted is remembered and applied once the document is in
  let v = validView(view);
  if (v === 'compare' && !(await ensureBaseline())) v = codeLang ? 'edit' : 'split';
  applyView(v);
}
// Re-evaluates the wanted view (link restored, server found, file type changed, link lost).
function refreshView() {
  if (compareBtn) {
    compareBtn.disabled = !compareOk();
    compareBtn.title = compareOk() ? 'Edits on the left, the file on disk on the right'
      : 'Compare needs a linked file (open or drop a file) and the md-editor server';
  }
  // Never mount/switch views from a not-yet-loaded editor (Compare would mount empty panes and
  // Preview would render the placeholder). The load paths call refreshView once docReady is true.
  if (!docReady) return;
  if (validView(wanted) !== app.dataset.view) setView(wanted, false);
}
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

/* ---------- Compare: the @codemirror/merge view ---------- */
// `cmp` is declared in util.js (null until the Compare view is first used).

cmpCopy.addEventListener('click', () => {
  if (baseline === null) return;
  copyText(baseline).then(() => {
    cmpCopy.textContent = 'Copied';
    setTimeout(() => { cmpCopy.textContent = 'Copy'; }, 1400);
  });
});

// The label doubles as a quiet "reload from disk" control: the file may have changed on disk after
// Compare was opened (another app, another tab). One click re-reads it and brings the right pane,
// the +N −M counts and the Unsaved chip back in step with the disk as it is now.
let reloadingDisk = false;
async function reloadBaseline() {
  if (reloadingDisk || !compareOk()) return;
  reloadingDisk = true;
  const prev = cmpLabel.textContent;
  cmpLabel.textContent = 'Reading disk…';
  try {
    // Bring the session's flushed baseline in step with the disk as it is now, then re-read
    // the text for the right pane.
    const open = serverRoot ? await resyncDocSession() : null;
    const disk = await readDisk();
    if (disk.readonly) setDocReadonly(true, disk.reason);
    setBaseline(disk.text, disk.mtime);   // refreshes the panes and recomputes the label
    // Unsaved means "differs from the disk copy", and the disk copy just changed. Same formula as
    // documentEdited(), minus its big-mode shortcut: this runs once per click, like the save path.
    const d = link && baseline !== null ? lfText(ed.getValue()) !== baseline : true;
    if (d !== dirty) { dirty = d; showLink(); }
    const readonly = disk.readonly || !!(open && open.readonly);
    const reason = disk.readonly ? disk.reason : ((open && open.reason) || '');
    setStatus(readonly ? reason : `Reloaded from disk at ${clock()}`);
  } catch (err) {
    cmpLabel.textContent = prev;
    setStatus(`Compare: could not read the file on disk: ${err.message}`, true);
  } finally {
    reloadingDisk = false;
  }
}
cmpLabel.addEventListener('click', reloadBaseline);
cmpLabel.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); reloadBaseline(); } });

// Tears down the mounted panes. The rebuild path calls this only once the replacement diff is
// ready, so the old text stays on screen instead of blanking while a large diff is computed.
function clearCompareView() {
  if (cmp) { cmp.destroy(); cmp = null; }
  cmpEl.replaceChildren();
  compareBuilt = null;
  compareLangName = null;
}

function buildCompareView(original, modified, changes) {
  clearCompareView();   // replace the previous panes; the old view stayed up while the diff ran
  const options = {
    parent: cmpEl,
    original,
    modified,
    filename: editorFilename(),        // both sides colour like the document being edited
    // Line numbers follow the editor's own setting (default off); #btnLines toggles both panes live.
    lineNumbers: lineNumbersOn(),
    // Your editable text on the left with diff bars, the file on disk read-only on the right — as before.
    orientation: 'b-a',
    readOnlyOriginal: true,
    readOnlyModified: false,
    syntaxHighlighting: true,
    theme: 'app',
    collapseUnchanged: false,          // the whole original stays visible, as before
    // Same Tab / shortcut behavior as the main editor (the wrapper forwards these to the editable pane).
    nativeTab: (view) => likelySuggestion(view),
    keybindings: [
      ...editorKeybindings(),
      // Undo/redo run through the MAIN editor's history (compare edits are mirrored into it, and
      // setModifiedValue() would leave stray full-replace entries in a local history otherwise).
      { key: 'Mod-z', run: undoFromCompare },
      { key: 'Mod-Z', run: redoFromCompare },
      { key: 'Mod-y', run: redoFromCompare },
    ],
    onModifiedChange: onCompareEdit,
    onSelectionChange: () => {
      if (typeof scheduleCursorSave === 'function') scheduleCursorSave();
    },
    onLinkClick: (target) => openLinkTarget(target),
  };
  if (changes) options.changes = changes;
  // Fade the new panes in. The old view stayed visible until this point, so the swap is a short
  // transition instead of a flash of empty space while a large diff is computed. The build can
  // block the main thread for a while, so wait for the transparent state to be painted before
  // starting the fade (double rAF); otherwise the transition finishes before the first frame.
  cmpEl.classList.add('cmp-fade');
  cmp = CM6.createCompareView(options);
  if (typeof watchCursorScroll === 'function') watchCursorScroll(cmp.view.b);
  requestAnimationFrame(() => requestAnimationFrame(() => cmpEl.classList.remove('cmp-fade')));
  compareBuilt = { original, modified };
  // Undo/redo from the macOS Edit menu, same as the main editor.
  cmp.view.b.contentDOM.addEventListener('beforeinput', menuHistoryInput);
  updateCompareLabel();
}

// The initial diff always runs off the main thread; the merge view is only mounted once the
// changes are known. Large documents keep the helper's diff (session mirror vs flushed baseline,
// computed on a blocking thread — neither string is shipped anywhere). Smaller ones use the
// wrapper's Web Worker, which runs the same @codemirror/merge algorithm as the synchronous path,
// so the bars and counts are identical — only the thread changes. A failure falls back to the
// synchronous path.
async function mountCompare() {
  const original = baseline || '';
  const modified = ed.getValue();
  const token = ++compareToken;
  const large = original.length + modified.length > LARGE_DIFF;
  if (large || typeof CM6.computeDiff === 'function') {
    compareComputing = true;
    if (large) cmpLabel.textContent = 'Computing diff…';
    let changes = null;
    if (large && serverRoot) {
      try {
        // every pending edit must be acked first: the diff must describe exactly the
        // document the page shows
        await drainDelta();
        const r = await api('/api/doc/diff', { client: clientId() }, 30000);
        if (Array.isArray(r.changes) && typeof CM6.diffChanges === 'function') {
          changes = CM6.diffChanges(r.changes);
        }
      } catch (err) { changes = null; }
    } else if (typeof CM6.computeDiff === 'function') {
      try { changes = await CM6.computeDiff(original, modified); }
      catch (err) { changes = null; }
    }
    if (token !== compareToken) return;
    if (app.dataset.view !== 'compare') {
      // Left Compare while the diff ran: allow a fresh mount next time.
      compareComputing = false;
      if (!cmp) cmpLabel.textContent = 'On disk';
      return;
    }
    // The disk copy or the edited text may have moved while the diff ran: start over.
    if (original !== (baseline || '') || modified !== ed.getValue()) {
      compareComputing = false;
      mountCompare();
      return;
    }
    compareComputing = false;
    buildCompareView(original, modified, changes || undefined);
  } else {
    buildCompareView(original, modified);
  }
  if (app.dataset.view === 'compare') {
    const sel = ed.view.state.selection.main;
    applyCursorToView(cmp.view.b, sel.head, sel.anchor);
    cmp.focusModified();
  }
}

// macOS Edit menu undo/redo arrive as beforeinput events (CodeMirror does not handle these two).
function menuHistoryInput(ev) {
  if (ev.inputType === 'historyUndo') { ev.preventDefault(); undoFromCompare(); }
  else if (ev.inputType === 'historyRedo') { ev.preventDefault(); redoFromCompare(); }
}

function undoFromCompare() {
  if (!cmp) return false;
  if (ed.undo() && cmp.getModifiedValue() !== ed.getValue()) cmp.setModifiedValue(ed.getValue());
  scheduleCompareLabel();
  return true;
}
function redoFromCompare() {
  if (!cmp) return false;
  if (ed.redo() && cmp.getModifiedValue() !== ed.getValue()) cmp.setModifiedValue(ed.getValue());
  scheduleCompareLabel();
  return true;
}

// A real edit in the compare view: replay the same changes into the main editor. Its onChange then
// runs the usual pipeline (autosave, stats, dirty, preview), and undo/redo keep working through the
// main editor's history. Our own sync pushes arrive as programmatic and are not mirrored back.
function onCompareEdit(info) {
  if (info.programmatic) { scheduleCompareLabel(); return; }
  try {
    ed.view.dispatch({ changes: info.update.changes });
  } catch (err) {
    // The two documents drifted apart (must not happen): resync wholesale, the compare side wins.
    ed.setValue(cmp.getModifiedValue());
    if (serverRoot && docSession) {
      deltaBaseUnknown = true;
      pumpDelta();
    }
  }
  scheduleCompareLabel();
}

// Brings both panes in step with the app state (entering Compare, a new document, a new baseline).
let compareLangName = null;
function refreshCompare() {
  if (app.dataset.view !== 'compare') return;
  if (!cmp) return;   // the initial diff is still running; it rechecks the text when it lands
  const text = ed.getValue();
  const original = baseline || '';
  if (original.length + text.length > LARGE_DIFF) {
    if (!compareBuilt || compareBuilt.original !== original || compareBuilt.modified !== text) {
      // Keep the old panes on screen while the new diff is computed; buildCompareView swaps them
      // in once it is ready (with a short fade), so a large Save never blanks the view.
      mountCompare();
    } else {
      updateCompareLabel();
    }
    return;
  }
  if (cmp.getModifiedValue() !== text) {
    const sel = cmp.view.b.state.selection.main;
    cmp.setModifiedValue(text);
    applyCursorToView(cmp.view.b, sel.head, sel.anchor);
  }
  if (baseline !== null && cmp.getOriginalValue() !== baseline) cmp.setOriginalValue(baseline);
  const langName = editorFilename();
  if (langName !== compareLangName) {
    cmp.setLanguage(null, langName);
    compareLangName = langName;
  }
  updateCompareLabel();
}

// "On disk · +N −M" from the merge chunks (line counts on each side).
function updateCompareLabel() {
  if (!cmp) return;
  let add = 0, del = 0;
  try {
    const docA = cmp.view.a.state.doc;
    const docB = cmp.view.b.state.doc;
    for (const ch of cmp.chunks) {
      add += docB.lineAt(ch.toB).number - docB.lineAt(ch.fromB).number;
      del += docA.lineAt(ch.toA).number - docA.lineAt(ch.fromA).number;
    }
  } catch (e) { /* the diff is being recomputed: keep the last label */ }
  cmpLabel.textContent = add || del ? `On disk · +${add} −${del}` : 'On disk · no changes';
}

let compareLabelTimer = 0;
function scheduleCompareLabel() {
  clearTimeout(compareLabelTimer);
  compareLabelTimer = setTimeout(updateCompareLabel, 150);
}

/* ---------- Scroll sync (proportional, both ways; split view) ---------- */
let syncing = null;
function sync(from, to) {
  if (syncing && syncing !== from) return;
  syncing = from;
  const max = from.scrollHeight - from.clientHeight;
  const ratio = max > 0 ? from.scrollTop / max : 0;
  to.scrollTop = ratio * (to.scrollHeight - to.clientHeight);
  clearTimeout(sync.t);
  sync.t = setTimeout(() => { syncing = null; }, 90);
}

// Attached at boot (app.js), once the editor exists. CodeMirror keeps the same scroller element
// across loadDocument calls, so the listener survives document switches.
function attachCompareScroll() {
  const edScroller = editorScroller();
  edScroller.addEventListener('scroll', () => {
    if (app.dataset.view === 'split') sync(edScroller, previewPane);
  });
  previewPane.addEventListener('scroll', () => {
    if (app.dataset.view === 'split') sync(previewPane, edScroller);
  });
}
