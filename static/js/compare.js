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
const viewKey = () => KEYS.view + (codeLang ? '.code' : '');
const defaultView = () => (codeLang || matchMedia('(max-width: 820px)').matches ? 'edit' : 'split');
let wanted = '';          // the user's choice; kept while Compare is unavailable (e.g. before the link is restored)
let baseline = null;      // the file as it is on disk (LF); null = not read yet
let baselineMtime = null; // server tag for baseline

const compareOk = () => !!(link && serverRoot);
function validView(v) {
  if (!(codeLang ? VIEWS_CODE : VIEWS_MD).includes(v)) v = defaultView();
  if (v === 'compare' && !compareOk()) v = codeLang ? 'edit' : 'split';
  if (bigMode && (v === 'split' || v === 'preview')) v = 'edit';   // same rule as the disabled buttons
  return v;
}

async function readDisk() {
  if (bigMode && link) {
    // A large original is read with the same chunked /api/readrange reader the editor open uses.
    const meta = await api('/api/filemeta', { path: link.path }, 8000);
    if (meta.bytes > MAX_NATIVE_FILE_SIZE) {
      let offset = 0, pendingCr = '';
      const chunks = [];
      while (offset < meta.bytes) {
        const part = await api('/api/readrange', { path: link.path, offset, length: BIG_CHUNK }, 15000);
        let chunk = pendingCr + (part.content || '');
        pendingCr = !part.done && chunk.endsWith('\r') ? '\r' : '';
        if (pendingCr) chunk = chunk.slice(0, -1);
        chunks.push(chunk.replace(/\r\n/g, '\n'));
        offset = part.next;
        if (part.done) break;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return { text: lfText(chunks.join('')), mtime: meta.mtime || null };
    }
  }
  const r = await api('/api/read', { path: link.path }, 8000);
  return { text: lfText(r.content), mtime: r.mtime || null };
}

async function ensureBaseline() {
  if (baseline !== null) return true;
  try {
    const disk = await readDisk();
    baseline = disk.text;
    baselineMtime = disk.mtime;
    return true;
  } catch (err) { setStatus(`Compare: could not read the file on disk: ${err.message}`, true); return false; }
}
function setBaseline(text, mtime = null) {
  baseline = text;
  baselineMtime = mtime;
  if (app.dataset.view === 'compare') refreshCompare();
}

function applyView(v, syncCompare = true) {
  app.dataset.view = v;
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  if (v === 'compare') {
    if (!cmp) mountCompare();
    refreshCompare();
    cmp.focusModified();       // the editable side takes over from the (hidden) main editor
  } else {
    // Safety net when leaving Compare: keep the main editor in step with edits made there.
    // Skipped while a large file is loading (setBigMode): the editor already holds the new
    // document, while the compare panes still hold the previous one.
    if (syncCompare && cmp && cmp.getModifiedValue() !== ed.getValue()) ed.setValue(cmp.getModifiedValue());
    if (v === 'edit' || v === 'split') ed.focus();
  }
}
async function setView(view, persist = true) {
  if (persist) { wanted = view; store.set(viewKey(), view); }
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
    const disk = await readDisk();
    setBaseline(disk.text, disk.mtime);   // refreshes the panes and recomputes the label
    // Unsaved means "differs from the disk copy", and the disk copy just changed. Same formula as
    // documentEdited(), minus its big-mode shortcut: this runs once per click, like the save path.
    const d = link && baseline !== null ? lfText(ed.getValue()) !== baseline : true;
    if (d !== dirty) { dirty = d; showLink(); }
    setStatus(`Reloaded from disk at ${clock()}`);
  } catch (err) {
    cmpLabel.textContent = prev;
    setStatus(`Compare: could not read the file on disk: ${err.message}`, true);
  } finally {
    reloadingDisk = false;
  }
}
cmpLabel.addEventListener('click', reloadBaseline);
cmpLabel.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); reloadBaseline(); } });

function mountCompare() {
  cmp = CM6.createCompareView({
    parent: cmpEl,
    original: baseline || '',
    modified: ed.getValue(),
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
  });
  // Undo/redo from the macOS Edit menu, same as the main editor.
  cmp.view.b.contentDOM.addEventListener('beforeinput', menuHistoryInput);
}

// macOS Edit menu undo/redo arrive as beforeinput events (CodeMirror does not handle these two).
function menuHistoryInput(ev) {
  if (ev.inputType === 'historyUndo') { ev.preventDefault(); undoFromCompare(); }
  else if (ev.inputType === 'historyRedo') { ev.preventDefault(); redoFromCompare(); }
}

function undoFromCompare() {
  if (!cmp) return false;
  if (ed.undo() && cmp.getModifiedValue() !== ed.getValue()) cmp.setModifiedValue(ed.getValue());
  updateCompareLabel();
  return true;
}
function redoFromCompare() {
  if (!cmp) return false;
  if (ed.redo() && cmp.getModifiedValue() !== ed.getValue()) cmp.setModifiedValue(ed.getValue());
  updateCompareLabel();
  return true;
}

// A real edit in the compare view: replay the same changes into the main editor. Its onChange then
// runs the usual pipeline (autosave, stats, dirty, preview), and undo/redo keep working through the
// main editor's history. Our own sync pushes arrive as programmatic and are not mirrored back.
function onCompareEdit(info) {
  if (info.programmatic) { updateCompareLabel(); return; }
  try {
    ed.view.dispatch({ changes: info.update.changes });
  } catch (err) {
    // The two documents drifted apart (must not happen): resync wholesale, the compare side wins.
    ed.setValue(cmp.getModifiedValue());
  }
  updateCompareLabel();
}

// Brings both panes in step with the app state (entering Compare, a new document, a new baseline).
function refreshCompare() {
  if (!cmp || app.dataset.view !== 'compare') return;
  const text = ed.getValue();
  if (cmp.getModifiedValue() !== text) cmp.setModifiedValue(text);
  if (baseline !== null && cmp.getOriginalValue() !== baseline) cmp.setOriginalValue(baseline);
  cmp.setLanguage(null, editorFilename());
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
