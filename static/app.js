// static/app.js

/* Hand-over from Sturdy Editor.app and boot.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File handed over by Sturdy Editor.app (opened with ?open) ---------- */
// The sample placeholder must never stand in for a file that failed to open.
function clearSampleIfShowing() {
  const sample = $('#sample').textContent.replace(/^\n/, '');
  if (!link && ed && ed.getValue() === sample) ed.loadDocument('', editorFilename());
}

async function openHandedOver(file) {
  let r;
  try {
    if (file) {
      const name = baseName(file);
      // The app handing back the file this tab already shows (tab resume / relaunch): the
      // document is already loaded from its session — opening it again would ask a nonsense
      // "Unsaved changes?" question and discard the journal. Nothing to do.
      if (link && docSession && docSession.alive && fullPath(link.path) === fullPath(file)) {
        ed.focus();
        return;
      }
      if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${name} anyway?`, 'Open anyway'))) return;
      await openDocument(file);
      return;
    }
    r = await api('/api/last', {}, 8000);
  }
  catch (err) {
    clearSampleIfShowing();
    setStatus(`Could not open the file from Sturdy Editor: ${err.message}`, true);
    return;
  }
  if (!file && !r.path) { setStatus('Sturdy Editor did not hand over a file', true); return; }
  if (!file) {
    // the last handed-over file: if it is the one this tab already shows, there is nothing to do
    if (link && docSession && docSession.alive && fullPath(link.path) === fullPath(r.path)) {
      ed.focus();
      return;
    }
    if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${r.name} anyway?`, 'Open anyway'))) return;
    await openDocument(r.path);
  }
}
async function openLastFromLauncher() {
  const file = new URLSearchParams(location.search).get('file');   // set per tab by Sturdy Editor.app
  const keep = [TAB && `tab=${TAB}`, SESSION && `session=${SESSION}`].filter(Boolean).join('&');
  history.replaceState(null, '', location.pathname + (keep ? `?${keep}` : ''));   // a reload must not re-open it
  return openHandedOver(file);
}

// Sturdy Editor.app suspends background tabs (frees their web process); it calls this first so
// nothing typed in this tab is lost. With the helper, the journal is the durability point: the
// pending delta is sent (keepalive) and the whole version is cached. The file on disk is only
// ever written by an explicit Save. Without the helper, the draft goes to localStorage as before.
window.mdEditorFlush = () => {
  clearTimeout(saveTimer);
  if (serverRoot) {
    flushDeltaForSuspension();
    fireDocSnapshot();
  } else {
    store.set(KEYS.doc, hugeMode ? '' : ed.getValue());
    store.set(KEYS.docOf, linkId());
  }
  store.set(KEYS.name, nameInput.value);
  saveHistoryState();
  saveCursorNow();
  return true;
};

// Suspension and unloading both flush the journal the same way (a reload resumes from it).
window.addEventListener('pagehide', () => {
  if (serverRoot) { flushDeltaForSuspension(); fireDocSnapshot(); }
});

// Toolbar "+" / ⌘O / drop: the app picked a file (and approved it with the helper) for this tab. It exists from the
// first moment, so an early call from the app is not lost; it simply waits until the link has been restored
// (otherwise restoreLink() could overwrite the result).
let bootDone;
const bootReady = new Promise((resolve) => { bootDone = resolve; });
window.mdEditorOpenFile = async (path) => { await bootReady; await openHandedOver(path); ed.focus(); return true; };

// Read by Sturdy Editor.app to avoid opening the same file in two tabs
window.mdEditorIsBlank = () => {
  const sample = $('#sample').textContent.replace(/^\n/, '');
  return !link && !dirty && (ed.getValue().trim() === '' || ed.getValue() === sample);
};
window.mdEditorLinkPath = () => (link && link.kind === 'server' ? fullPath(link.path) : null);
// With the helper, a dirty document of any size is recoverable from its journal, so a tab may
// always be suspended. Without it, a dirty large file keeps its WebPage alive (its draft would
// not fit localStorage); clean large files may be reloaded from disk.
window.mdEditorCanSuspend = () => !(hugeMode && dirty && !serverRoot);

/* ---------- Undo history across tab unloading ----------
   When Sturdy Editor.app unloads a tab because of the Max loaded tabs limit, mdEditorFlush stores the
   editor state (document + undo/redo) beside the draft. Boot restores it for the same app launch;
   the entry is consumed on read, so a manual reload always starts from the current draft. History
   written by an earlier launch has a different SESSION and is dropped. Explicitly closing a tab
   removes its keys (clearStoredState), as does opening a different document. */
function saveHistoryState() {
  if (hugeMode) return;   // getStateJSON() would serialize the whole huge document
  if (ed && ed.view.state.doc.length >= BIG_LIMIT) return;
  try {
    const state = ed ? ed.getStateJSON() : null;
    store.set(KEYS.state, state ? JSON.stringify({ session: SESSION, state }) : '');
  } catch (err) {
    console.error('Could not cache the editor history:', err);
  }
}

function restoreHistoryState() {
  try {
    const raw = store.get(KEYS.state);
    if (!raw) return false;
    store.set(KEYS.state, '');              // one-shot: the live editor is authoritative after this
    const saved = JSON.parse(raw);
    if (!saved || saved.session !== SESSION || !saved.state) return false;
    ed.setStateJSON(saved.state);
    return true;
  } catch (err) {
    console.error('Could not restore the editor history:', err);
    return false;
  }
}

/* ---------- Boot ---------- */
// With the helper, this tab's draft lives in the session journal on the helper side (durable
// per keystroke): boot resumes it — doc/open recovers the journal, doc/text brings the text
// back in chunks. Without the helper, the localStorage draft is the draft, exactly as before.
async function restoreSessionDraft() {
  let r = null;
  try {
    r = await openDocSession(link ? link.path : null);
  } catch (err) {
    docSession = null;
    if (err.data && err.data.outside && link) {
      const lp = link.path;
      showLink();
      askAllow(lp, () => { restoreSessionDraft(); });
      return;
    }
    if (link && err.status) {
      link = null;
      dirty = false;
      setStatus(`Previous link was dropped: ${err.message}`, true);
      showLink();
      // a file was expected and could not be opened: never leave the sample placeholder on screen
      ed.loadDocument('', editorFilename());
      try { r = await openDocSession(null); } catch (e) { return; }
    } else {
      return;   // the helper is unreachable: the page keeps its no-server behavior
    }
  }
  crlf = !!r.crlf;
  setDocReadonly(!!r.readonly, r.reason || '');
  let mirrorText = null;
  if (link) {
    try { mirrorText = await readSessionText(r, r.bytes); } catch (e) {
      // the file was expected and the text could not be read: empty editor + error, never the sample
      docSession = null;
      ed.loadDocument('', editorFilename());
      return;
    }
    pauseCursorTracking();
    // The document is loaded BEFORE anything that can refresh the view: setDocExt/showLink
    // re-evaluate the wanted view, and Compare must never mount from a not-yet-loaded editor.
    ed.loadDocument(mirrorText, r.name, loadOptionsFor(r, mirrorText));
    store.set(KEYS.state, '');
    setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
    baseline = r.dirty ? null : mirrorText;   // a clean session's mirror is the disk copy
    baselineMtime = r.mtime || null;
    dirty = !!r.dirty;
    setDocExt(extOf(r.name));
    nameInput.value = stripExt(r.name);
    fitName();
    resetRenameState();
    resetScroll();
    showLink();
    setStatus(`Linked to ${fullPath(link.path)} — Save overwrites it`);
    if (r.resumed) setStatus('Recovered the unsaved edits from this tab');
  } else if (r.resumed || r.dirty) {
    try { mirrorText = await readSessionText(r, r.bytes); } catch (e) { return; }
    ed.loadDocument(mirrorText, editorFilename(), loadOptionsFor(r, mirrorText));
    setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
    dirty = true;
    setStatus('');   // the reader's progress line is spent; the cache message is the status now
    showLink();
  } else {
    // fresh document: no draft to resume. The session opens at the first edit (its empty
    // mirror would otherwise blank the preview and stats until then); until then the page
    // counts and renders locally, exactly like a no-server page.
    closeDocSession();
  }
  // Undo history cached at suspension (same app launch only). If it is newer than the journal
  // (a delta raced the suspension), the page doc wins and the next delta says so wholesale.
  if (restoreHistoryState() && mirrorText !== null && ed.view.state.doc.toString() !== mirrorText) {
    deltaBaseUnknown = true;
    dirty = true;
    showLink();
    pumpDelta();
  }
  // Compare may have mounted during the load (setDocExt/showLink refresh the view): bring both
  // panes in step with the document that is now in the editor.
  if (app.dataset.view === 'compare') {
    if (baseline === null) await ensureBaseline();
    refreshCompare();
  }
  render();
  updateStats();
  scheduleSave();
  scheduleDirtyCheck();   // the chip must converge to the content truth even if a flag leaked in
}

function bootApp() {
  setDocExt(store.get(KEYS.ext) || 'md');
  // First paint: with the helper, a tab that will show a file starts EMPTY — the placeholder
  // must never flash before the file (or its loading progress) arrives. A fresh tab keeps the
  // sample; without the helper, today's localStorage draft loads.
  let firstDoc = null;
  if (!serverLikely()) {
    firstDoc = store.get(KEYS.doc);
  } else {
    const params = new URLSearchParams(location.search);
    let fileExpected = params.has('open') || params.has('file');
    if (!fileExpected) {
      try {
        const meta = JSON.parse(store.get(KEYS.link) || 'null');
        fileExpected = !!(meta && meta.kind === 'server' && meta.path && isAbs(meta.path));
      } catch (e) { /* not a link */ }
    }
    if (fileExpected) firstDoc = '';
  }
  ed.loadDocument(firstDoc !== null ? firstDoc : $('#sample').textContent.replace(/^\n/, ''), editorFilename());
  if (!serverLikely()) restoreHistoryState();
  setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
  nameInput.value = store.get(KEYS.name) || 'untitled';
  fitName();
  resetRenameState();
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
  render();
  updateStats();
  restoreLink().then(async () => {
    if (link) setStatus(`Linked to ${link.kind === 'server' ? link.path : link.name} — Save overwrites it`);
    return detectServer();
  }).then(async () => {
    // The session (linked or unlinked) is this tab's draft store; it also validates the
    // restored link, checks read-only state and enforces the open limit.
    if (serverRoot) await restoreSessionDraft();
    refreshView();       // Compare becomes available once the link and the server are known
    if (serverRoot && new URLSearchParams(location.search).has('open')) {
      bootDone();
      await openLastFromLauncher();
      // The handed-over file may have been cancelled or replaced by the restored link: make sure
      // tracking starts even when no document load ran.
      if (!cursorWatcherReady) await restoreCursorPosition();
      return;
    }
    await restoreCursorPosition();
    bootDone();
  }).catch((err) => {
    console.error('Boot failed:', err);
    restoreCursorPosition().finally(bootDone);
  });
}

/* The editor (and everything that touches it) starts only after the CM6 bundle is ready: it is an
   ES module that loads in parallel with these classic scripts and may finish after them. */
cm6Ready.then(() => {
  if (!createEditorNow()) return;   // the bundle is missing: createEditorNow explained it on the page
  attachCompareScroll();
  bootApp();
});
