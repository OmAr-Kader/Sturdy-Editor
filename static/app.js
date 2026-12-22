// static/app.js

/* Hand-over from Sturdy Editor.app and boot.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File handed over by Sturdy Editor.app (opened with ?open) ---------- */
// The sample placeholder must never stand in for a file that failed to open.
function clearSampleIfShowing() {
  const sample = $('#sample').textContent.replace(/^\n/, '');
  // A string of a different length cannot equal the sample, so the whole-document copy is only
  // needed when the lengths already match.
  if (!link && ed && ed.view.state.doc.length === sample.length && ed.getValue() === sample) {
    ed.loadDocument('', editorFilename());
  }
}

async function openHandedOver(file, cloneFrom = undefined) {
  let r;
  const openOpts = cloneFrom ? { cloneFrom } : {};
  try {
    if (file) {
      const name = baseName(file);
      // The app handing back the file this tab already shows (tab resume / relaunch): the
      // document is already loaded from its session — opening it again would ask a nonsense
      // "Unsaved changes?" question and discard the journal. Nothing to do.
      if (link && fullPath(link.path) === fullPath(file)) {
        if (docReady) { ed.focus(); return; }
        // Link is right but the boot restore has not finished/failed: load it now, no prompt.
        await openDocument(file, openOpts);
        return;
      }
      if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${name} anyway?`, 'Open anyway'))) return;
      await openDocument(file, openOpts);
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
    if (link && fullPath(link.path) === fullPath(r.path)) {
      if (docReady) { ed.focus(); return; }
      await openDocument(r.path, openOpts);
      return;
    }
    if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${r.name} anyway?`, 'Open anyway'))) return;
    await openDocument(r.path, openOpts);
  }
}
async function openLastFromLauncher() {
  const params = new URLSearchParams(location.search);
  const file = params.get('file');   // set per tab by Sturdy Editor.app
  const cloneFrom = params.get('cloneFrom') || undefined;
  const keep = [TAB && `tab=${TAB}`, SESSION && `session=${SESSION}`].filter(Boolean).join('&');
  history.replaceState(null, '', location.pathname + (keep ? `?${keep}` : ''));   // a reload must not re-open it
  const result = await openHandedOver(file, cloneFrom);
  if (projectRoot && link) await revealInTree(fullPath(link.path));
  return result;
}

// Sturdy Editor.app suspends background tabs (frees their web process); it calls this first so
// nothing typed in this tab is lost. With the helper, the journal is the durability point: the
// pending delta is sent (keepalive) and the whole version is cached. The file on disk is only
// ever written by an explicit Save. Without the helper, the draft goes to localStorage as before.
window.mdEditorFlush = async () => {
  clearTimeout(saveTimer);
  if (serverMode()) {
    // Swift awaits this before tearing the page down: let pending edits land in the journal,
    // then wait for the snapshot so a dirty draft survives even if the file changes on disk.
    await drainDelta();
    await fireDocSnapshot();
  } else if (docReady) {
    store.set(KEYS.doc, hugeMode ? '' : ed.getValue());
    store.set(KEYS.docOf, linkId());
  }
  if (docReady) store.set(KEYS.name, nameInput.value);
  await Promise.all([saveHistoryState(), saveCursorNow()]);
  return true;
};

// Suspension and unloading both flush the journal the same way (a reload resumes from it).
window.addEventListener('pagehide', () => {
  if (serverMode()) { flushDeltaForSuspension(); fireDocSnapshot(); }
  saveHistoryState();
});

// Toolbar "+" / ⌘O / drop: the app picked a file (and approved it with the helper) for this tab. It exists from the
// first moment, so an early call from the app is not lost; it simply waits until the link has been restored
// (otherwise restoreLink() could overwrite the result).
let bootDone;
const bootReady = new Promise((resolve) => { bootDone = resolve; });
window.mdEditorOpenFile = async (path) => {
  await bootReady;
  await openHandedOver(path);
  if (projectRoot && link) await revealInTree(fullPath(link.path));
  ed.focus();
  return true;
};
window.mdEditorOpenProject = async (path) => { await bootReady; await setProject(path); return true; };

// Called by Sturdy Editor.app when the tab or app becomes active again. The helper compares the
// linked file on disk with the session; a clean tab reloads silently, a dirty tab asks first.
window.mdEditorCheckDisk = async () => {
  if (!bootComplete) return false;
  return checkDiskForCurrentTab();
};

// Read by Sturdy Editor.app before reusing or dropping a tab. The decision lives in the helper,
// which owns the rope; the local check below is only the fallback for a tab without a live session
// (a fresh draft, where the document is small anyway).
window.mdEditorIsBlank = async () => {
  // A booting/loading tab is never "blank" and must not be reused/removed: its journal draft
  // (unlinked included) may not have been restored yet.
  if (!docReady || !bootComplete) return false;
  if (link || dirty) return false;
  if (docSession && docSession.alive) {
    try {
      const r = await api('/api/doc/blank', { client: clientId() }, 4000);
      if (typeof r.blank === 'boolean') return r.blank;
    } catch (e) { /* helper unavailable: fall through to the local check */ }
  }
  const sample = $('#sample').textContent.replace(/^\n/, '');
  return ed.getValue().trim() === '' || ed.getValue() === sample;
};
window.mdEditorLinkPath = () => {
  if (link && link.kind === 'server') return fullPath(link.path);
  // Before restoreLink runs (or if boot is still in flight), the stored link is still the truth.
  try {
    const meta = JSON.parse(store.get(KEYS.link) || 'null');
    if (meta && meta.kind === 'server' && meta.path && isAbs(meta.path)) return meta.path;
  } catch (e) { /* not a link */ }
  return null;
};
// With the helper, a dirty document of any size is recoverable from its journal, so a tab may
// always be suspended. Without it, a dirty large file keeps its WebPage alive (its draft would
// not fit localStorage); clean large files may be reloaded from disk.
window.mdEditorCanSuspend = () => !(hugeMode && dirty && !serverMode());

/* ---------- Undo history across tab unloading ----------
   When Sturdy Editor.app unloads a tab because of the Max loaded tabs limit, mdEditorFlush stores the
   editor state (document + undo/redo) beside the draft. Boot restores it for the same app launch;
   the entry is consumed on read, so a manual reload always starts from the current draft. History
   written by an earlier launch has a different SESSION and is dropped. Explicitly closing a tab
   removes its keys (clearStoredState), as does opening a different document. */
function saveHistoryState() {
  // Never cache a half-booted editor (empty first paint / placeholder): restoring that state
  // later would wipe the real document recovered from the journal.
  if (!docReady) return;
  if (hugeMode) return;   // getStateJSON() would serialize the whole huge document
  if (ed && ed.view.state.doc.length >= BIG_LIMIT) return;
  try {
    const state = ed ? ed.getStateJSON() : null;
    if (!state) return dropHistoryState();
    const payload = JSON.stringify({ session: SESSION, doc: docIdentity(), ready: true, state });
    // Undo history is a convenience; never let it crowd out the small critical keys in quota.
    if (payload.length > 1500000) return dropHistoryState();
    if (serverMode() && docSession) {
      // The helper writes it next to the journal: no synchronous localStorage copy on the main
      // thread. keepalive lets the request finish while the page is being torn down.
      store.set(KEYS.state, '');   // an older localStorage copy must not win on the next boot
      return fetch('/api/doc/sethistory', {
        method: 'POST',
        headers: DELTA_HEADERS,
        body: JSON.stringify({ client: clientId(), json: payload }),
        keepalive: true,
      }).catch(() => {});
    }
    store.set(KEYS.state, payload);
  } catch (err) {
    console.error('Could not cache the editor history:', err);
  }
}

function dropHistoryState() {
  store.set(KEYS.state, '');
  if (serverMode() && docSession) {
    return fetch('/api/doc/sethistory', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId(), json: '' }),
      keepalive: true,
    }).catch(() => {});
  }
}
window.mdEditorDropHistory = () => { dropHistoryState(); return true; };

async function restoreHistoryState(opened) {
  let raw = store.get(KEYS.state);
  if (!raw && opened && typeof opened.history === 'string') raw = opened.history;
  if (!raw) return false;
  try {
    const saved = JSON.parse(raw);
    if (!saved || saved.session !== SESSION || saved.ready !== true ||
        saved.doc !== docIdentity() || !saved.state) {
      await dropHistoryState();
      return false;
    }
    ed.setStateJSON(saved.state);
    await dropHistoryState();               // one-shot: the live editor is authoritative after this
    return true;
  } catch (err) {
    await dropHistoryState();
    console.error('Could not restore the editor history:', err);
    return false;
  }
}

/* ---------- Boot ---------- */
let restoreToken = 0;
let restoreRetryTimer = 0;

function scheduleRestoreRetry(token, wantFull) {
  clearTimeout(restoreRetryTimer);
  restoreRetryTimer = setTimeout(() => {
    if (token !== restoreToken) return;
    const cur = link ? fullPath(link.path) : null;
    if (cur !== wantFull) return;
    restoreSessionDraft();
  }, 2000);
}

// With the helper, this tab's draft lives in the session journal on the helper side (durable
// per keystroke): boot resumes it — doc/open recovers the journal, doc/text brings the text
// back in chunks. Without the helper, the localStorage draft is the draft, exactly as before.
async function restoreSessionDraft() {
  const token = ++restoreToken;
  clearTimeout(restoreRetryTimer);
  const wantPath = link ? link.path : null;
  const wantFull = link ? fullPath(link.path) : null;
  const cloneFrom = wantPath ? (new URLSearchParams(location.search).get('cloneFrom') || undefined) : undefined;
  let r = null;
  try {
    r = await requestDocOpenWithRetry(wantPath, cloneFrom ? { cloneFrom } : {}, 4, () => token !== restoreToken);
  } catch (err) {
    if (token !== restoreToken) return;
    if (err.data && err.data.outside && link) {
      const lp = link.path;
      showLink();
      askAllow(lp, () => {
        if (token === restoreToken && link && fullPath(link.path) === fullPath(lp)) restoreSessionDraft();
      });
      return;
    }
    if (link) {
      // Keep the link! A transient/permission/missing-file failure must never silently unlink
      // the tab; show the error and retry while the link still points at this file.
      setStatus(`Could not open ${link.name}: ${err.message}`, true);
      showLink();
      scheduleRestoreRetry(token, wantFull);
      return;
    }
    return;   // unlinked: helper unreachable, page keeps its no-server behavior
  }
  if (token !== restoreToken) return;
  if ((link ? fullPath(link.path) : null) !== wantFull) return;   // link changed while in flight
  adoptDocSession(r);
  crlf = !!r.crlf;
  setDocReadonly(!!r.readonly, r.reason || '');
  let mirrorText = null;
  if (link) {
    try { mirrorText = await readSessionTextWithRetry(r, r.bytes); }
    catch (e) {
      if (token !== restoreToken) return;
      setStatus(`Could not read ${link.name}: ${e.message}`, true);
      showLink();
      scheduleRestoreRetry(token, wantFull);
      return;
    }
    if (token !== restoreToken) return;
    if ((link ? fullPath(link.path) : null) !== wantFull) return;
    pauseCursorTracking();
    // The document is loaded BEFORE anything that can refresh the view: setDocExt/showLink
    // re-evaluate the wanted view, and Compare must never mount from a not-yet-loaded editor.
    ed.loadDocument(mirrorText, r.name, loadOptionsFor(r, mirrorText));
    setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
    docReady = true;
    baseline = r.dirty ? null : mirrorText;   // a clean session's mirror is the disk copy
    baselineMtime = r.mtime || null;
    dirty = !!r.dirty;
    setDocExt(extOf(r.name));
    nameInput.value = r.name;
    fitName();
    resetRenameState();
    resetScroll();
    showLink();
    if (r.resumed) setStatus('Recovered the unsaved edits from this tab');
  } else if (r.resumed || r.dirty) {
    try { mirrorText = await readSessionTextWithRetry(r, r.bytes); }
    catch (e) {
      if (token !== restoreToken) return;
      setStatus(`Could not read the draft: ${e.message}`, true);
      scheduleRestoreRetry(token, wantFull);
      return;
    }
    if (token !== restoreToken) return;
    if (link) return;
    ed.loadDocument(mirrorText, editorFilename(), loadOptionsFor(r, mirrorText));
    setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
    docReady = true;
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
  if (await restoreHistoryState(r) && mirrorText !== null && ed.view.state.doc.toString() !== mirrorText) {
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
  if (docReady) await restoreCursorPosition();   // focus Edit/Compare after a retry succeeds too
  if (docReady && link && r.diskChanged && r.dirty) await resolveDiskConflictAfterOpen(r);
}

function bootApp() {
  setDocExt(store.get(KEYS.ext) || 'md');
  // The name field must be populated before the first loadDocument so editorFilename() (language
  // detection) sees the restored extension, not the HTML default.
  nameInput.value = fullDocName(store.get(KEYS.name));
  fitName();
  // First paint: with the helper, a tab that will show a file starts EMPTY — the placeholder
  // must never flash before the file (or its loading progress) arrives. A fresh tab keeps the
  // sample; without the helper, today's localStorage draft loads.
  let firstDoc = null;
  let fileExpected = false;
  if (!serverLikely()) {
    firstDoc = store.get(KEYS.doc);
  } else {
    const params = new URLSearchParams(location.search);
    fileExpected = params.has('open') || params.has('file');
    if (!fileExpected) {
      try {
        const meta = JSON.parse(store.get(KEYS.link) || 'null');
        fileExpected = !!(meta && meta.kind === 'server' && meta.path && isAbs(meta.path));
      } catch (e) { /* not a link */ }
    }
    if (fileExpected) firstDoc = '';
  }
  ed.loadDocument(firstDoc !== null ? firstDoc : $('#sample').textContent.replace(/^\n/, ''), editorFilename());
  docReady = !serverLikely() || !fileExpected;
  if (!serverLikely()) restoreHistoryState();
  setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
  resetRenameState();
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
  render();
  updateStats();
  let bootRetryTimer = 0;
  let bootRetrying = false;
  const finishBoot = async () => {
    if (location.protocol === 'mdeditor:' && !serverRoot) {
      bootRetrying = true;
      setStatus('Could not reach the editor helper — retrying…', true);
      clearTimeout(bootRetryTimer);
      bootRetryTimer = setTimeout(async () => {
        await detectServer();
        finishBoot();
      }, 2000);
      return;
    }
    if (bootRetrying) { bootRetrying = false; setStatus(''); }
    // The session (linked or unlinked) is this tab's draft store; it also validates the
    // restored link, checks read-only state and enforces the open limit.
    if (serverRoot) await restoreSessionDraft();
    await restoreProject();
    refreshView();       // Compare becomes available once the link and the server are known
    if (serverRoot && new URLSearchParams(location.search).has('open')) {
      await openLastFromLauncher();
      // The handed-over file may have been cancelled or replaced by the restored link: make sure
      // tracking starts even when no document load ran.
      if (!cursorWatcherReady) await restoreCursorPosition();
      bootComplete = true;
      bootDone();
      return;
    }
    if (!cursorWatcherReady) await restoreCursorPosition();
    bootComplete = true;
    bootDone();
  };
  restoreLink().then(async () => {
    return detectServer();
  }).then(finishBoot).catch((err) => {
    console.error('Boot failed:', err);
    if (link) { setStatus(`Could not restore ${link.name}: ${err.message}`, true); showLink(); }
    restoreCursorPosition().finally(() => { bootComplete = true; bootDone(); });
  });
}

/* The editor (and everything that touches it) starts only after the CM6 bundle is ready: it is an
   ES module that loads in parallel with these classic scripts and may finish after them. */
cm6Ready.then(() => {
  if (!createEditorNow()) return;   // the bundle is missing: createEditorNow explained it on the page
  attachCompareScroll();
  bootApp();
});
