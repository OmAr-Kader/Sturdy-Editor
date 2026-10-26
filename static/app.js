/* Hand-over from MD Editor.app and boot.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File handed over by MD Editor.app (opened with ?open) ---------- */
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
  catch (err) { setStatus(`Could not open the file from MD Editor: ${err.message}`, true); return; }
  if (!r.path) { setStatus('MD Editor did not hand over a file', true); return; }
  if (dirty && link && !(await askYesNo('Unsaved changes', `You have unsaved changes in ${link.name}.\nOpen ${r.name} anyway?`, 'Open anyway'))) return;
  applyDocument(r.content, r.name, { kind: 'server', path: r.path, name: r.name }, r.mtime || null);
}
async function openLastFromLauncher() {
  const file = new URLSearchParams(location.search).get('file');   // set per tab by MD Editor.app
  history.replaceState(null, '', location.pathname + (TAB ? `?tab=${TAB}` : ''));   // a reload must not re-open it
  return openHandedOver(file);
}

// MD Editor.app suspends background tabs (frees their web process); it calls this first so the
// debounced draft save cannot be lost.
window.mdEditorFlush = () => {
  clearTimeout(saveTimer);
  store.set(KEYS.doc, bigMode ? '' : editor.value);
  store.set(KEYS.name, nameInput.value);
  store.set(KEYS.docOf, linkId());
  histSave();
  return true;
};

// Toolbar "+" / ⌘O / drop: the app picked a file (and approved it with the helper) for this tab. It exists from the
// first moment, so an early call from the app is not lost; it simply waits until the link has been restored
// (otherwise restoreLink() could overwrite the result).
let bootDone;
const bootReady = new Promise((resolve) => { bootDone = resolve; });
window.mdEditorOpenFile = async (path) => { await bootReady; await openHandedOver(path); documentFocus(); return true; };

// Read by MD Editor.app to avoid opening the same file in two tabs
window.mdEditorIsBlank = () => {
  const sample = $('#sample').textContent.replace(/^\n/, '');
  const text = documentValue();
  return !link && !dirty && (text.trim() === '' || text === sample);
};
window.mdEditorLinkPath = () => (link && link.kind === 'server' ? fullPath(link.path) : null);
// A dirty large file is intentionally not copied to localStorage. Keep its WebPage alive when the
// user changes tabs rather than risking data loss; clean large files may be reloaded from disk.
window.mdEditorCanSuspend = () => !(bigMode && dirty);

/* ---------- Boot ---------- */
setDocExt(store.get(KEYS.ext) || 'md');
const saved = store.get(KEYS.doc);
editor.value = saved !== null ? saved : $('#sample').textContent.replace(/^\n/, '');
if (editor.value.length > MAX_NATIVE_FILE_SIZE) setBigMode(true, editor.value);
histLoad();
nameInput.value = store.get(KEYS.name) || 'untitled';
fitName();
updateTitle();
wanted = store.get(viewKey()) || '';
refreshView();
render();
restoreLink().then(() => {
  if (link) setStatus(`Linked to ${link.kind === 'server' ? link.path : link.name} — Save overwrites it`);
  return detectServer();
}).then(async () => {
  // a restored link has no disk copy yet: read it once so Unsaved is exact
  if (!bigMode && link && baseline === null && await ensureBaseline()) { dirty = lfText(documentValue()) !== baseline; showLink(); }
  refreshView();       // Compare becomes available once the link and the server are known
  bootDone();
  if (serverRoot && new URLSearchParams(location.search).has('open')) return openLastFromLauncher();
}).catch((err) => { bootDone(); console.error('Boot failed:', err); });
