// static/js/link.js

/* Linking to a file, the Rust helper API, status panel.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File actions ---------- */
function safeName() {
  return stripExt(nameInput.value.trim() || 'untitled').replace(/[\\/:*?"<>|]+/g, '-');
}

function safeFileName() {
  return fullDocName(nameInput.value).replace(/[\\/:*?"<>|]+/g, '-');
}

function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Linking to a real file on disk ----------
   The page never touches the disk itself. Sturdy Editor.app hands over a path, and every read / write /
   diff goes through the Rust helper (/api/*). Without the helper, Save downloads a copy. */
const chipEl = $('#link');

let link = null;        // { kind: 'server', path, name }
let serverRoot = null;  // set when the md-editor server answers
let dirty = false;      // edited since last save/open
let linkChase = false;  // the short "cache write happened" flash is running on the chip
let dialogOpen = false; // an OS file dialog is already showing; ignore further clicks
let crlf = false;       // opened file used Windows line endings; keep them on save
let fileMsg = '', cacheMsg = '', fileErr = false;

const stripExt = (n) => (isKnownExt(extOf(n)) ? n.replace(/\.[A-Za-z0-9]+$/, '') : n);
const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const baseName = (p) => p.split(/[\\/]/).pop();
const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
const fullPath = (p) => (isAbs(p) || !serverRoot ? p : serverRoot.replace(/[\\/]$/, '') + '/' + p);

function renderStatus() {
  animateStatusResize(() => {
    savedEl.replaceChildren();
    if (fileMsg) {
      const msg = document.createElement('span');
      msg.className = fileErr ? 'err' : 'msg';
      msg.textContent = fileMsg;
      savedEl.append(msg);
    }
    if (cacheMsg) {
      if (fileMsg) savedEl.append(' · ');
      const cache = document.createElement('span');
      cache.className = 'ok';
      cache.textContent = cacheMsg;
      savedEl.append(cache);
    }
    savedEl.classList.toggle('err', fileErr);
  });
}
function setStatus(msg, isErr = false) { fileMsg = msg; fileErr = isErr; renderStatus(); }

function syncMedia() {
  const full = link && link.kind === 'server' ? fullPath(link.path) : '';
  // unlinked document: the folder of the document is unknown, so relative paths fall back to the server's root folder
  const dir = full && isAbs(full) ? full.replace(/[\\/][^\\/]*$/, '') || '/' : (serverRoot && isAbs(serverRoot) ? serverRoot : '');
  setMediaContext(dir, !!serverRoot && /^(https?|mdeditor):$/.test(location.protocol));
}

function updateTitle() {
  const n = link ? link.name : fullDocName(nameInput.value);
  document.title = (dirty ? '• ' : '') + n;
}

/* The chase is the status of one event only: the debounced cache write in scheduleSave (editor.js)
   just ran. It flashes for CACHE_CHASE_MS and is never on while the user is typing. Green,
   unlinked and idle orange chips never show it. */
function setLinkChase(on) {
  const want = !!on && !!link && dirty;
  if (linkChase === want) return;
  linkChase = want;
  chipEl.classList.toggle('checking', want);
}

function showLink() {
  if (!link) { baseline = null; baselineMtime = null; }
  syncMedia();
  updateTitle();
  persistLink();
  refreshView();
  animateStatusResize(() => {
    if (link) {
      const chase = linkChase && dirty;
      if (!chase) linkChase = false;   // the flash is over (or was for another document)
      chipEl.className = 'link on' + (dirty ? ' dirty' : '') + (chase ? ' checking' : '');
      chipEl.textContent = dirty ? 'Unsaved' : 'Linked';
      chipEl.title = `Save overwrites ${fullPath(link.path)} (click for file info)`;
    } else {
      linkChase = false;
      chipEl.className = 'link off';
      chipEl.textContent = 'Not linked';
      chipEl.title = serverRoot
        ? 'Open a file from Sturdy Editor.app to overwrite it. Save as… picks a path. (Click for file info)'
        : 'The Rust helper is not reachable, so Save downloads a copy. (Click for file info)';
    }
  });
}


/* ---------- Renaming a linked file ----------
   The name field shows the full file name, extension included, so the extension can be changed
   too. Typing never unlinks the document. The ✓ / ✗ pair after the name field is the only way to
   commit: ✓ renames the file on disk (never overwriting an existing file) and moves the link
   there; ✗ puts the old name back. */
const nameOkBtn = $('#nameOk');
const nameCancelBtn = $('#nameCancel');
const renameActions = $('#renameActions');
let renameOriginal = null;     // the field's value when editing began (unlinked documents)
let renameCheckTimer = 0;
let renameCheckSeq = 0;
let renameBusy = false;
let renameProblem = '';

const nameFieldValue = () => nameInput.value.trim();

function candidateFileName() {
  const name = nameFieldValue();
  if (!link) return fullDocName(name);
  return name || ('untitled.' + docExt);
}

function oldNameValue() {
  return link ? link.name : (renameOriginal ?? nameInput.value);
}

function renameChanged() {
  return nameFieldValue() !== oldNameValue();
}

function setRenameState(problem = '', checking = false) {
  renameProblem = problem || '';
  const changed = renameChanged();
  const valid = !renameProblem && !checking && changed && !renameBusy;
  // The pair is not a permanent part of the toolbar: it only exists while the typed name differs
  // from the name the document is linked to (and vanishes again when the user types it back).
  renameActions.hidden = !changed;
  nameOkBtn.disabled = !valid;
  nameCancelBtn.disabled = renameBusy || !changed;
  nameInput.classList.toggle('bad', !!renameProblem && changed);
  nameInput.classList.toggle('good', valid);
  nameOkBtn.title = renameProblem
    || (checking ? 'Checking the name…' : (changed ? `Rename to ${candidateFileName()}` : 'The name has not changed'));
  nameCancelBtn.title = changed ? `Keep ${link ? link.name : 'the current name'}` : 'The name has not changed';
}

function resetRenameState() {
  renameOriginal = nameInput.value;
  clearTimeout(renameCheckTimer);
  renameCheckSeq++;
  setRenameState('', false);
}

function scheduleRenameCheck() {
  clearTimeout(renameCheckTimer);
  const seq = ++renameCheckSeq;
  const base = nameFieldValue();
  if (!renameChanged()) { setRenameState('', false); return; }
  if (!link) {
    const ext = extOf(base);
    if (base && ext && !isKnownExt(ext)) { setRenameState('That file type is not supported', false); return; }
    setRenameState('', false);
    return;
  }
  if (!serverRoot) { setRenameState('', false); return; }
  setRenameState('', true);
  renameCheckTimer = setTimeout(async () => {
    try {
      const r = await api('/api/namecheck', { path: link.path, base, ext: '' }, 5000);
      if (seq !== renameCheckSeq) return;
      if (!r.ok) { setRenameState(r.problem || 'That name is not allowed', false); return; }
      if (!isKnownExt(extOf(r.name))) { setRenameState('That file type is not supported', false); return; }
      setRenameState(r.exists ? 'A file with that name already exists' : '', false);
    } catch (err) {
      if (seq !== renameCheckSeq) return;
      setRenameState(err.status === 403 ? 'That folder is outside the allowed folders' : `Could not check the name: ${err.message || err}`, false);
    }
  }, 250);
}

async function commitRename() {
  if (renameBusy) return;
  const name = nameFieldValue();
  if (!link) {
    // Unlinked: the name is only the title used by Save/Export, but the extension still picks
    // the document type (Markdown vs code) and the extension Save/Export appends.
    let next = name || ('untitled.' + docExt);
    const ext = extOf(next);
    if (!ext) {
      next = fullDocName(next);
    } else if (!isKnownExt(ext)) {
      setRenameState('That file type is not supported', false);
      setStatus('That file type is not supported', true);
      return;
    }
    nameInput.value = next;
    fitName();
    if (ext && ext !== docExt) { setDocExt(ext); render(); }
    updateTitle();
    scheduleSave();
    renameOriginal = next;
    setRenameState('', false);
    nameInput.blur();
    return;
  }
  if (!renameChanged()) { nameInput.blur(); return; }
  if (!serverRoot) { setStatus('The Rust helper is not reachable, so the file cannot be renamed on disk', true); return; }
  renameBusy = true;
  setRenameState('', false);
  try {
    await syncSessionForSave();
    const check = await api('/api/namecheck', { path: link.path, base: name, ext: '' }, 5000);
    if (!check.ok) { setRenameState(check.problem, false); setStatus(check.problem, true); return; }
    if (!isKnownExt(extOf(check.name))) {
      setRenameState('That file type is not supported', false);
      setStatus('That file type is not supported', true);
      return;
    }
    if (check.exists) { setRenameState('A file with that name already exists', false); return; }
    const oldFull = fullPath(link.path);
    // A real rename on disk: the old name disappears, so renaming back to it works and the
    // project tree / other tabs follow the new path.
    const data = await api('/api/rename', { path: link.path, newName: check.name }, 8000);
    await applyPathRename(oldFull, data.abs, false, true);
    setStatus(`Renamed to ${link.name}`);
  } catch (err) {
    if (err.status === 409) {
      setStatus('A file with that name already exists — nothing was overwritten', true);
      setRenameState('A file with that name already exists', false);
    } else if (err.status === 400) {
      const problem = err.message || 'That name is not allowed';
      setStatus(problem, true);
      setRenameState(problem, false);
    } else {
      setStatus(`Could not rename: ${err.message || err}`, true);
    }
  } finally {
    renameBusy = false;
    setRenameState(renameProblem, false);
  }
}

function cancelRename() {
  if (renameBusy) return;
  nameInput.value = link ? link.name : (renameOriginal ?? nameInput.value);
  fitName();
  updateTitle();
  scheduleSave();
  resetRenameState();
  nameInput.blur();
}

nameOkBtn.addEventListener('click', commitRename);
nameCancelBtn.addEventListener('click', cancelRename);


let persistedLink = undefined, persistReady = false;
// Identity of a link = its FULL path. Never a bare file name.
const linkId = () => (!link ? '' : 'server:' + fullPath(link.path));
function persistLink() {
  if (!persistReady) return;
  store.set(KEYS.dirty, dirty ? '1' : '0');
  if (link === persistedLink) return;
  persistedLink = link;
  if (!link) { store.set(KEYS.link, ''); scheduleSave(); return; }
  const full = fullPath(link.path);             // absolute, so a different start folder can never change what it points to
  store.set(KEYS.link, isAbs(full) ? JSON.stringify({ kind: 'server', path: full, name: link.name }) : '');
  scheduleSave();                               // keep the cached text and its link in step
}
async function restoreLink() {
  let meta = null;
  try { meta = JSON.parse(store.get(KEYS.link) || 'null'); } catch (e) { meta = null; }
  if (meta && meta.kind === 'server' && meta.path && isAbs(meta.path)) {
    link = { kind: 'server', path: meta.path, name: baseName(meta.path) };
  }
  // The cached text must belong to exactly this link, otherwise Save could overwrite the wrong
  // file. Only a no-server draft (kept in localStorage) can mismatch: with the helper, the
  // journal on the helper side is the draft and always belongs to its own path.
  if (link && !serverLikely() && store.get(KEYS.doc) && store.get(KEYS.docOf) !== linkId()) link = null;
  if (!link) store.set(KEYS.link, '');   // drop an invalid/legacy stored link instead of retrying it forever
  dirty = link ? store.get(KEYS.dirty) === '1' : false;
  persistedLink = link;
  persistReady = true;
  showLink();
}

/* ---------- Document session: the journal on the helper is the draft ----------
   One live mirror per tab (see docsession.rs), fed by small per-keystroke deltas. A delta is
   durable the moment the helper acks it (journal + fsync) — there is no debounce timer
   between typing and durable storage. One request is in flight at a time; bursts typed while
   a request is out are composed (ChangeSet.compose) and sent on ack. Any problem answers
   { resync } and the session is reopened — the journal recovers everything acked, so a resync
   never loses content the page still shows. */
let docSession = null;        // { rev, path: link path or null, alive, mirrorLen } — null until first open
let lastAckedRev = null;      // the rev the page doc is known to match (deltas compose from here)
let deltaPending = null;      // { cs: composed ChangeSet, len: post-change UTF-16 length }
let deltaSending = false;     // one in-flight /api/doc/delta
let deltaBaseUnknown = false; // the page doc may differ from the mirror: the next delta is a full replace
let sessionRetryTimer = 0;
let sessionBusy = false;      // a session is being swapped (open/rekey): hold new sends
let reopenPromise = null;     // single-flight reopenDocSession
let sessionEpoch = 0;         // bumps whenever the live session is adopted/closed (stale replies are ignored)
let docOpenChain = Promise.resolve();   // serializes /api/doc/open so the helper's session always matches the last request

const serverLikely = () => /^(https?|mdeditor):$/.test(location.protocol);
// The helper-backed mode: always true for the app's own scheme (even before /api/ping answers),
// and true on http(s) once the helper has answered. A plain static page stays in no-server mode.
const serverMode = () => !!serverRoot || location.protocol === 'mdeditor:';
const DELTA_HEADERS = { 'Content-Type': 'application/json', 'X-MD-Editor': '1' };

function sessionPath() {
  if (docSession) return docSession.path;
  return link && link.kind === 'server' ? link.path : null;
}

// One /api/doc/open request at a time. The helper keys its live session by client id, so two
// overlapping opens (boot restore + a handed-over file, a retry + a user open) must not race.
function requestDocOpen(path, opts = {}) {
  const body = {
    client: clientId(),
    path: path || undefined,
    fresh: opts.fresh ? true : undefined,
    cloneFrom: opts.cloneFrom || undefined,
  };
  const run = docOpenChain.then(() => api('/api/doc/open', body, 60000));
  docOpenChain = run.catch(() => {});
  return run;
}

// Transient helper failures (restart, XPC interruption, slow external drive) must not drop a
// tab's link or leave its editor blank. Permanent policy errors are returned immediately.
async function requestDocOpenWithRetry(path, opts = {}, attempts = 4, shouldAbort = null) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try { return await requestDocOpen(path, opts); }
    catch (err) {
      lastErr = err;
      if (shouldAbort && shouldAbort()) throw err;
      if (err.data && err.data.outside) throw err;
      if (err.status === 400 || err.status === 413) throw err;
      if (i < attempts - 1) await sleep(250 * (i + 1));
    }
  }
  throw lastErr;
}

// Installs the response of /api/doc/open as this tab's live session. `len` is the mirror's
// UTF-16 length, so a full-replace delta can always address the exact mirror it is replacing.
function adoptDocSession(r) {
  sessionEpoch++;
  clearTimeout(sessionRetryTimer);
  // r.path is the canonical form the helper echoes (relative to the root, or absolute outside it)
  docSession = {
    rev: r.rev || 0,
    path: r.path || null,
    alive: true,
    mirrorLen: typeof r.len === 'number' ? r.len : null,
  };
  lastAckedRev = typeof r.rev === 'number' ? r.rev : null;
  deltaBaseUnknown = false;
  return docSession;
}

async function openDocSession(path, opts = {}) {
  const r = await requestDocOpen(path, opts);
  adoptDocSession(r);
  return r;
}

function markSessionDead() {
  if (docSession) docSession.alive = false;
}

function scheduleSessionRetry() {
  clearTimeout(sessionRetryTimer);
  sessionRetryTimer = setTimeout(() => { pumpDelta(); }, 5000);
}

// Reopens a dead session. The journal recovers every acked edit, so when the recovered rev
// still matches what the page composes from, the pending burst simply continues. Otherwise the
// base moved (helper restarted on an older journal, file changed externally): the page doc is
// authoritative and the next delta replaces the mirror wholesale.
async function reopenDocSession() {
  if (reopenPromise) return reopenPromise;
  reopenPromise = (async () => {
    const path = sessionPath();
    const wasUnknown = deltaBaseUnknown;
    const prevAcked = lastAckedRev;   // capture before adoptDocSession overwrites it
    const epoch = sessionEpoch;
    let unknownNow = wasUnknown;
    let r;
    try {
      r = await requestDocOpen(path);
    } catch (err) {
      deltaBaseUnknown = unknownNow;
      markSessionDead();
      scheduleSessionRetry();
      return false;
    }
    if (sessionEpoch !== epoch) return false;   // another open adopted a session meanwhile
    unknownNow = wasUnknown || deltaBaseUnknown;
    adoptDocSession(r);
    if (unknownNow || prevAcked === null || r.rev !== prevAcked) {
      // The base moved (helper restarted on an older journal, file changed externally, or the
      // page doc was never synced): compare and reconcile — the page doc wins.
      try {
        const mirror = await readSessionText(null, 0);
        if (docSession && docSession.path === (r.path || null)) {
          docSession.mirrorLen = mirror.length;
          deltaPending = null;
          deltaBaseUnknown = true;
        }
      } catch (err) {
        deltaBaseUnknown = unknownNow;
        markSessionDead();
        scheduleSessionRetry();
        return false;
      }
    }
    return true;
  })();
  try {
    return await reopenPromise;
  } finally {
    reopenPromise = null;
  }
}

// Re-reads the file from disk into the session's flushed baseline (Compare's reload does this),
// then reconciles the mirror with the page doc if the recovery moved.
async function resyncDocSession() {
  if (!serverRoot || !docSession) return;
  sessionBusy = true;
  const path = sessionPath();
  const wasUnknown = deltaBaseUnknown;
  const prevAcked = lastAckedRev;
  const epoch = sessionEpoch;
  let unknownNow = wasUnknown;
  let opened = null;
  try {
    const r = await requestDocOpen(path);
    if (sessionEpoch !== epoch) return;
    // Keep a divergence flagged while the request was in flight (e.g. undo history restored
    // during boot): adopting the session must not silently clear it.
    unknownNow = wasUnknown || deltaBaseUnknown;
    adoptDocSession(r);
    // The open answer is also where the file's read-only state comes from now: Compare no longer
    // re-reads the file to find out.
    if (r.readonly) setDocReadonly(true, r.reason || '');
    if (unknownNow || prevAcked === null || r.rev !== prevAcked) {
      const mirror = await readSessionText(null, 0);
      if (docSession && docSession.path === (r.path || null)) {
        docSession.mirrorLen = mirror.length;
        deltaPending = null;
        deltaBaseUnknown = true;
      }
    }
    opened = r;
  } catch (err) {
    deltaBaseUnknown = unknownNow;
    markSessionDead();
    scheduleSessionRetry();
  } finally {
    sessionBusy = false;
  }
  pumpDelta();
  return opened;
}

// Waits (bounded) until every pending edit has been acked, so server-side views (Compare's
// initial diff) see exactly the document the page shows.
async function drainDelta() {
  const deadline = Date.now() + 3000;
  while ((deltaPending || deltaSending || deltaBaseUnknown) && Date.now() < deadline) {
    pumpDelta();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

// Brings the mirror in step with the page doc (reopens a dead session, sends every pending
// edit) so a Save writes exactly what the user sees.
async function syncSessionForSave() {
  if (!serverMode()) return;
  await drainDelta();
  if (!docSession || !docSession.alive) {
    await reopenDocSession();
    await drainDelta();
  }
  if (docSession && docSession.alive &&
      docSession.mirrorLen !== ed.view.state.doc.length) {
    deltaBaseUnknown = true;
    await drainDelta();
  }
}

function sendDelta(changes, postLen) {
  if (!serverMode()) return;
  deltaPending = deltaPending ? { cs: deltaPending.cs.compose(changes), len: postLen } : { cs: changes, len: postLen };
  pumpDelta();
}

async function pumpDelta() {
  if (deltaSending || sessionBusy || (!deltaPending && !deltaBaseUnknown)) return;
  if (!docSession || !docSession.alive) {
    if (!(await reopenDocSession())) return;
    if (!deltaPending && !deltaBaseUnknown) return;
  }
  const sess = docSession;
  const epoch = sessionEpoch;
  deltaSending = true;
  let burst = null;
  try {
    let edits, len;
    if (deltaBaseUnknown) {
      // The mirror and the page doc diverged (fresh document, recovered history): one full
      // replace makes them identical again. This is not the typing path. Never guess the old
      // mirror length: read it first when the session did not report it.
      if (typeof sess.mirrorLen !== 'number') {
        const mirror = await readSessionText(null, 0);
        if (docSession !== sess || sessionEpoch !== epoch) return;
        sess.mirrorLen = mirror.length;
      }
      const text = ed.view.state.doc.toString();
      edits = [{ from: 0, to: sess.mirrorLen, insert: text }];
      len = text.length;
    } else {
      burst = deltaPending;
      deltaPending = null;
      if (!burst) return;
      edits = [];
      burst.cs.iterChanges((fromA, toA, fromB, toB, inserted) => {
        edits.push({ from: fromA, to: toA, insert: inserted.toString() });
      });
      len = burst.len;
    }
    const res = await fetch('/api/doc/delta', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId(), rev: sess.rev, edits, len }),
      keepalive: true,
    });
    const r = await res.json().catch(() => null);
    if (docSession !== sess || sessionEpoch !== epoch) return;
    if (r && typeof r.rev === 'number') {
      sess.rev = r.rev;
      sess.mirrorLen = len;
      deltaBaseUnknown = false;
      lastAckedRev = r.rev;
    } else {
      sessionDeltaFailed(burst);
    }
  } catch (err) {
    if (docSession === sess && sessionEpoch === epoch) sessionDeltaFailed(burst);
  } finally {
    deltaSending = false;
    // Send any burst that was composed while this request was in flight (and heal a session
    // that changed underneath us). The old code called pumpDelta() before clearing the flag,
    // which made that call a no-op until the next keystroke.
    if (docSession && docSession.alive && (deltaPending || deltaBaseUnknown)) pumpDelta();
  }
}

function sessionDeltaFailed(burst) {
  // Put the burst back (oldest first); the mirror was not touched, so it still applies after
  // the session reopens. The retry timer and the next keystroke both pump again.
  if (burst && deltaPending) deltaPending = { cs: burst.cs.compose(deltaPending.cs), len: deltaPending.len };
  else if (burst) deltaPending = burst;
  markSessionDead();
  scheduleSessionRetry();
}

// Tab suspension / pagehide: the burst in flight is already durable-bound (keepalive); send
// the rest against the rev that request will ack. If the prediction is wrong, the next boot's
// reconcile heals it — nothing acked is ever lost.
function flushDeltaForSuspension() {
  if (!deltaPending || !docSession || !docSession.alive) return;
  if (!deltaSending) { pumpDelta(); return; }
  const burst = deltaPending;
  deltaPending = null;
  const edits = [];
  burst.cs.iterChanges((fromA, toA, fromB, toB, inserted) => {
    edits.push({ from: fromA, to: toA, insert: inserted.toString() });
  });
  fetch('/api/doc/delta', {
    method: 'POST',
    headers: DELTA_HEADERS,
    body: JSON.stringify({ client: clientId(), rev: docSession.rev + 1, edits, len: burst.len }),
    keepalive: true,
  }).catch(() => {});
  docSession.rev += 1;   // optimistic: a mismatch resyncs and the next open reconciles
  docSession.mirrorLen = burst.len;
  lastAckedRev = docSession.rev;
}

// Caches the whole mirror in the journal (the helper writes its own copy; no text crosses the
// wire). No file on disk is written — the file only ever changes through an explicit Save.
// Returns the fetch promise so suspension/termination can await the snapshot before the page
// is torn down (an aborted snapshot would leave only raw entries, which cannot be replayed
// onto an externally changed file).
function fireDocSnapshot() {
  if (!docSession || !docSession.alive) return Promise.resolve();
  try {
    return fetch('/api/doc/snapshot', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId() }),
      keepalive: true,
    }).catch(() => {});
  } catch (e) {
    return Promise.resolve();
  }
}

// Ends this tab's session for `path` (or the current one). Called when a different document
// is opened in the same tab: the previous document's draft journal must not linger.
function closeDocSession(path) {
  const hasArg = path !== undefined;
  const target = hasArg ? path : (docSession ? docSession.path : undefined);
  if (!docSession && !hasArg) return;
  try {
    fetch('/api/doc/close', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId(), path: target || undefined }),
      keepalive: true,
    }).catch(() => {});
  } catch (e) { /* ignore */ }
  const closingCurrent = !docSession || !hasArg || docSession.path === target;
  if (closingCurrent) {
    sessionEpoch++;
    docSession = null;
    lastAckedRev = null;
    deltaPending = null;
    deltaBaseUnknown = false;
    clearTimeout(sessionRetryTimer);
  }
}

// Points this tab's session at a different document: after a Save re-keyed the file, a Save As
// chose a new path, or a rename unlinked the document. With `savedLf` (the LF text a Save just
// wrote) the new mirror is known exactly; otherwise the mirror comes from the journal and is
// compared — either way, the page doc wins and the next delta says so wholesale if they differ.
async function rekeyDocSession(newPath, savedLf) {
  sessionBusy = true;
  const prevPath = docSession ? docSession.path : null;
  try {
    // An unlinked draft's journal is spent once its text is in the saved file.
    if (prevPath === null && docSession && newPath) closeDocSession();
    const r = await requestDocOpen(newPath);
    adoptDocSession(r);
    deltaPending = null;
    if (typeof savedLf === 'string') {
      docSession.mirrorLen = savedLf.length;
      if (ed.view.state.doc.toString() !== savedLf) deltaBaseUnknown = true;
    } else {
      const mirror = await readSessionText(null, 0);
      docSession.mirrorLen = mirror.length;
      if (ed.view.state.doc.toString() !== mirror) deltaBaseUnknown = true;
    }
    // the previous document's journal must not linger; its draft is this session's now
    if (prevPath && prevPath !== docSession.path) closeDocSession(prevPath);
  } catch (err) {
    markSessionDead();
    scheduleSessionRetry();
  } finally {
    sessionBusy = false;
  }
  pumpDelta();
}

async function api(url, body, timeoutMs = 0, outerCtl = null, retried = false) {
  const ctl = outerCtl || (timeoutMs ? new AbortController() : null);
  const timer = ctl && timeoutMs ? setTimeout(() => ctl.abort(), timeoutMs) : 0;
  try {
    const res = await fetch(url, Object.assign(
      body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MD-Editor': '1' }, body: JSON.stringify(body) }
        : { method: 'GET' },
      ctl ? { signal: ctl.signal } : {}
    ));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || res.statusText); err.status = res.status; err.data = data;
      if (res.status === 409 && url.startsWith('/api/doc/') && url !== '/api/doc/open'
        && data.error === 'No session for this tab' && !retried) {
        markSessionDead();
        if (await reopenDocSession()) {
          await drainDelta();
          return api(url, body, timeoutMs, outerCtl, true);
        }
      }
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('The server took too long to answer');
    throw err;
  } finally { clearTimeout(timer); }
}

/* ---------- Opening links (Cmd+click in Edit/Compare, plain click in Preview) ----------
   Rust resolves reference labels, heading anchors and local paths, then opens external URLs and
   local files through macOS. The page only sends the clicked target. */
async function openLinkTarget(target) {
  const t = typeof target === 'string' ? { href: target } : (target || {});
  const href = typeof t.href === 'string' ? t.href.trim() : '';
  const ref = typeof t.ref === 'string' ? t.ref.trim() : '';
  if (!href && !ref) return;
  if (serverMode()) {
    try {
      const body = {};
      if (href) body.href = href;
      if (ref) body.ref = ref;
      if (docSession) body.client = clientId();
      else if (!codeLang && (ref || href.startsWith('#'))) body.text = ed.view.state.doc.toString();
      const r = await api('/api/link/open', body, 15000);
      if (r && r.kind === 'anchor') {
        if (r.found) await applyPreviewAnchor(r);
        return;
      }
      return;
    } catch (err) {
      setStatus(`Could not open link: ${err.message || err}`, true);
      return;
    }
  }
  // Static page without the helper: keep the old browser behavior.
  if (href.startsWith('#')) { scrollPreviewToAnchorFallback(href); return; }
  if (href && !/^(javascript|data|vbscript):/i.test(href)) window.open(href, '_blank', 'noopener');
}

const diag = { err: '', shown: false };

async function detectServer() {
  diag.err = '';
  if (/^(https?|mdeditor):$/.test(location.protocol)) {
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      try {
        const r = await api('/api/ping', null, 5000);
        serverRoot = r.root;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        serverRoot = null;
        if (i < 4) await sleep(200 * (i + 1));
      }
    }
    if (lastErr) diag.err = lastErr.message || String(lastErr);
  } else {
    // opened straight from disk (no server behind the page)
    serverRoot = null;
  }
  updateStats();   // switch from the boot-time local count to the helper once it is known
  // A restored link's readability, permission and size are checked when the session opens
  // (restoreSessionDraft / openDocument), which also enforces the larger open limit.
  showLink();
  if (!link && !serverRoot) openDiag(true);
}

/* ---------- File info panel (opened by the link chip) ---------- */
const diagEl = $('#diag');

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n, u = -1;
  do { v /= 1024; u++; } while (v >= 1024 && u < units.length - 1);
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
}

function openDiag(auto = false) {
  if (auto) { if (diag.shown) return; diag.shown = true; }
  diagEl.replaceChildren();
  const h = document.createElement('h2');
  const bar = document.createElement('div');
  bar.className = 'diag-actions';
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Close';
  close.addEventListener('click', () => { diagEl.hidden = true; });
  if (link && serverRoot) {
    h.textContent = link.name;
    const loc = document.createElement('p');
    loc.className = 'file-loc';
    loc.textContent = fullPath(link.path);
    const size = document.createElement('p');
    size.className = 'file-size';
    size.textContent = '…';
    api('/api/fileinfo', { path: link.path }, 8000).then((r) => {
      if (typeof r.bytes === 'number') {
        size.textContent = fmtBytes(r.bytes);
        size.title = `${r.bytes.toLocaleString()} bytes`;
      } else {
        size.textContent = '';
      }
    }).catch(() => { size.textContent = ''; });
    const reveal = document.createElement('button');
    reveal.type = 'button';
    reveal.className = 'btn-primary';
    reveal.textContent = 'Open in Finder';
    reveal.addEventListener('click', async () => {
      try { await api('/api/reveal', { path: link.path }, 8000); }
      catch (err) { setStatus(`Could not reveal in Finder: ${err.message}`, true); }
    });
    bar.append(reveal, close);
    diagEl.append(h, loc, size, bar);
  } else {
    h.textContent = 'Not linked';
    const p = document.createElement('p');
    p.className = 'verdict';
    p.textContent = serverRoot
      ? 'Open a file from Sturdy Editor.app to link it. Save overwrites the file it is linked to.'
      : 'The Rust helper is not reachable, so Save downloads a copy instead of overwriting a file.';
    bar.append(close);
    diagEl.append(h, p, bar);
  }
  diagEl.hidden = false;
}
chipEl.addEventListener('click', () => openDiag(false));
chipEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDiag(false); } });
document.addEventListener('pointerdown', (e) => {
  if (diagEl.hidden) return;
  if (diagEl.contains(e.target) || chipEl.contains(e.target)) return;
  diagEl.hidden = true;
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !diagEl.hidden) diagEl.hidden = true;
});
