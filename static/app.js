// static/app.js

/* Hand-over from Sturdy Editor.app and boot.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File handed over by Sturdy Editor.app (opened with ?open) ---------- */
async function openHandedOver(file) {
  let r;
  try {
    if (file) {
      const name = baseName(file);
      if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${name} anyway?`, 'Open anyway'))) return;
      await openDocument(file);
      return;
    }
    r = await api('/api/last', {}, 8000);
  }
  catch (err) { setStatus(`Could not open the file from Sturdy Editor: ${err.message}`, true); return; }
  if (!r.path) { setStatus('Sturdy Editor did not hand over a file', true); return; }
  if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${r.name} anyway?`, 'Open anyway'))) return;
  await applyDocument(r.content, r.name, { kind: 'server', path: r.path, name: r.name }, r.mtime || null, false, false, r, r);
}
async function openLastFromLauncher() {
  const file = new URLSearchParams(location.search).get('file');   // set per tab by Sturdy Editor.app
  const keep = [TAB && `tab=${TAB}`, SESSION && `session=${SESSION}`].filter(Boolean).join('&');
  history.replaceState(null, '', location.pathname + (keep ? `?${keep}` : ''));   // a reload must not re-open it
  return openHandedOver(file);
}

// Sturdy Editor.app suspends background tabs (frees their web process); it calls this first so the
// debounced draft save cannot be lost. The draft and this launch's undo history are cached.
window.mdEditorFlush = () => {
  clearTimeout(saveTimer);
  store.set(KEYS.doc, bigMode ? '' : ed.getValue());
  store.set(KEYS.name, nameInput.value);
  store.set(KEYS.docOf, linkId());
  saveHistoryState();
  saveCursorNow();
  return true;
};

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
// A dirty large file is intentionally not copied to localStorage. Keep its WebPage alive when the
// user changes tabs rather than risking data loss; clean large files may be reloaded from disk.
window.mdEditorCanSuspend = () => !(bigMode && dirty);

/* ---------- Undo history across tab unloading ----------
   When Sturdy Editor.app unloads a tab because of the Max loaded tabs limit, mdEditorFlush stores the
   editor state (document + undo/redo) beside the draft. Boot restores it for the same app launch;
   the entry is consumed on read, so a manual reload always starts from the current draft. History
   written by an earlier launch has a different SESSION and is dropped. Explicitly closing a tab
   removes its keys (clearStoredState), as does opening a different document. */
function saveHistoryState() {
  if (bigMode) return;   // getStateJSON() would serialize the whole large document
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
// A linked large file is never cached (storing multi-MB text in localStorage is too slow in WebKit),
// so reopening its tab finds an empty draft. Show the file as it is on disk instead — the same chunked
// read, big mode and clean state as a fresh open. This also ignores a draft left by an older build:
// a large file always opens as the original, never as a stale cached copy. A small file's draft is
// real (unsaved) content and is kept as-is.
async function restoreBigOriginal() {
  try {
    const meta = await api('/api/filemeta', { path: link.path }, 8000);
    if (meta.bytes < BIG_LIMIT) return false;
    await openDocument(link.path);
    return true;
  } catch (err) { return false; }   // unreadable or offline: fall back to the usual boot behavior
}

function bootApp() {
  setDocExt(store.get(KEYS.ext) || 'md');
  const saved = store.get(KEYS.doc);
  ed.loadDocument(saved !== null ? saved : $('#sample').textContent.replace(/^\n/, ''), editorFilename());
  restoreHistoryState();
  setBigMode(ed.view.state.doc.length >= BIG_LIMIT);
  nameInput.value = store.get(KEYS.name) || 'untitled';
  fitName();
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
  render();
  updateStats();
  let restoredLarge = false;
  restoreLink().then(async () => {
    if (link) setStatus(`Linked to ${link.kind === 'server' ? link.path : link.name} — Save overwrites it`);
    // Large files are never cached, so load the original before detectServer() can make Compare
    // available. Otherwise Compare is built from the empty draft and its editable side stays empty.
    if (link && baseline === null) restoredLarge = await restoreBigOriginal();
    return detectServer();
  }).then(async () => {
    // a restored link has no disk copy yet: read it once so Unsaved is exact
    if (link && baseline === null && !restoredLarge) {
      if (await ensureBaseline()) {
        dirty = lfText(ed.getValue()) !== baseline; showLink();
      }
    }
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
