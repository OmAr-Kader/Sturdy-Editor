// static/js/link.js

/* Linking to a file, the Rust helper API, status panel.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- File actions ---------- */
function safeName() {
  return stripExt(nameInput.value.trim() || 'untitled').replace(/[\\/:*?"<>|]+/g, '-');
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
let dialogOpen = false; // an OS file dialog is already showing; ignore further clicks
let crlf = false;       // opened file used Windows line endings; keep them on save
let fileMsg = '', cacheMsg = '', fileErr = false;

const stripExt = (n) => (isKnownExt(extOf(n)) ? n.replace(/\.[A-Za-z0-9]+$/, '') : n);
const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const baseName = (p) => p.split(/[\\/]/).pop();
const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
const fullPath = (p) => (isAbs(p) || !serverRoot ? p : serverRoot.replace(/[\\/]$/, '') + '/' + p);

function renderStatus() {
  savedEl.textContent = [fileMsg, cacheMsg].filter(Boolean).join(' · ');
  savedEl.classList.toggle('err', fileErr);
}
function setStatus(msg, isErr = false) { fileMsg = msg; fileErr = isErr; renderStatus(); }

function syncMedia() {
  const full = link && link.kind === 'server' ? fullPath(link.path) : '';
  // unlinked document: the folder of the document is unknown, so relative paths fall back to the server's root folder
  const dir = full && isAbs(full) ? full.replace(/[\\/][^\\/]*$/, '') || '/' : (serverRoot && isAbs(serverRoot) ? serverRoot : '');
  setMediaContext(dir, !!serverRoot && /^(https?|mdeditor):$/.test(location.protocol));
}

function updateTitle() {
  const n = link ? link.name : (nameInput.value.trim() || 'untitled') + '.' + docExt;
  document.title = (dirty ? '• ' : '') + n;
}

function showLink() {
  if (!link) { baseline = null; baselineMtime = null; }
  syncMedia();
  updateTitle();
  persistLink();
  refreshView();
  if (link) {
    chipEl.className = 'link on' + (dirty ? ' dirty' : '');
    chipEl.textContent = (dirty ? 'Unsaved · ' : 'Linked · ') + link.name;
    chipEl.title = `Save overwrites ${fullPath(link.path)}`;
  } else {
    chipEl.className = 'link off';
    chipEl.textContent = 'Not linked';
    chipEl.title = serverRoot
      ? 'Open a file from Sturdy Editor.app to overwrite it. Save as… picks a path.'
      : 'The Rust helper is not reachable, so Save downloads a copy.';
  }
}


/* ---------- Remember the link across reload / close ----------
   A link is a plain absolute path kept in this tab's localStorage. */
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

const serverLikely = () => /^(https?|mdeditor):$/.test(location.protocol);
const DELTA_HEADERS = { 'Content-Type': 'application/json', 'X-MD-Editor': '1' };

function sessionPath() {
  if (docSession) return docSession.path;
  return link && link.kind === 'server' ? link.path : null;
}

async function openDocSession(path, opts = {}) {
  const r = await api('/api/doc/open', { client: clientId(), path: path || undefined, fresh: opts.fresh ? true : undefined }, 15000);
  // r.path is the canonical form the helper echoes (relative to the root, or absolute outside it)
  docSession = { rev: r.rev || 0, path: r.path || null, alive: true, mirrorLen: null };
  lastAckedRev = typeof r.rev === 'number' ? r.rev : null;
  deltaBaseUnknown = false;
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
  const path = sessionPath();
  const wasUnknown = deltaBaseUnknown;
  const prevAcked = lastAckedRev;   // capture before openDocSession overwrites it
  let r;
  try {
    r = await openDocSession(path);
  } catch (err) {
    markSessionDead();
    scheduleSessionRetry();
    return false;
  }
  if (wasUnknown || prevAcked === null || r.rev !== prevAcked) {
    // The base moved (helper restarted on an older journal, file changed externally, or the
    // page doc was never synced): compare and reconcile — the page doc wins.
    try {
      const mirror = await readSessionText(null, 0);
      docSession.mirrorLen = mirror.length;
      deltaPending = null;
      deltaBaseUnknown = true;
    } catch (err) {
      markSessionDead();
      scheduleSessionRetry();
      return false;
    }
  }
  return true;
}

// Re-reads the file from disk into the session's flushed baseline (Compare's reload does this),
// then reconciles the mirror with the page doc if the recovery moved.
async function resyncDocSession() {
  if (!serverRoot || !docSession) return;
  sessionBusy = true;
  const wasUnknown = deltaBaseUnknown;
  const prevAcked = lastAckedRev;
  try {
    const r = await openDocSession(sessionPath());
    if (wasUnknown || prevAcked === null || r.rev !== prevAcked) {
      const mirror = await readSessionText(null, 0);
      docSession.mirrorLen = mirror.length;
      deltaPending = null;
      deltaBaseUnknown = true;
    }
  } catch (err) {
    markSessionDead();
    scheduleSessionRetry();
  } finally {
    sessionBusy = false;
  }
  pumpDelta();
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
  if (!serverRoot) return;
  await drainDelta();
  if (!docSession || !docSession.alive) {
    await reopenDocSession();
    await drainDelta();
  }
}

function sendDelta(changes, postLen) {
  if (!serverRoot) return;
  deltaPending = deltaPending ? { cs: deltaPending.cs.compose(changes), len: postLen } : { cs: changes, len: postLen };
  pumpDelta();
}

async function pumpDelta() {
  if (deltaSending || sessionBusy || (!deltaPending && !deltaBaseUnknown)) return;
  if (!docSession || !docSession.alive) {
    if (!(await reopenDocSession())) return;
    if (!deltaPending && !deltaBaseUnknown) return;
  }
  deltaSending = true;
  const sess = docSession;
  let burst = null;
  try {
    let edits, len;
    if (deltaBaseUnknown) {
      // The mirror and the page doc diverged (fresh document, recovered history): one full
      // replace makes them identical again. This is not the typing path.
      const text = ed.view.state.doc.toString();
      edits = [{ from: 0, to: sess.mirrorLen || 0, insert: text }];
      len = text.length;
    } else {
      burst = deltaPending;
      deltaPending = null;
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
    if (r && typeof r.rev === 'number') {
      sess.rev = r.rev;
      sess.mirrorLen = len;
      deltaBaseUnknown = false;
      lastAckedRev = r.rev;
      if (deltaPending || deltaBaseUnknown) pumpDelta();
    } else {
      sessionDeltaFailed(burst);
    }
  } catch (err) {
    sessionDeltaFailed(burst);
  } finally {
    deltaSending = false;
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
function fireDocSnapshot() {
  if (!docSession || !docSession.alive) return;
  try {
    fetch('/api/doc/snapshot', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId() }),
      keepalive: true,
    }).catch(() => {});
  } catch (e) { /* ignore */ }
}

// Ends this tab's session for `path` (or the current one). Called when a different document
// is opened in the same tab: the previous document's draft journal must not linger.
function closeDocSession(path) {
  if (!docSession && !path) return;
  try {
    fetch('/api/doc/close', {
      method: 'POST',
      headers: DELTA_HEADERS,
      body: JSON.stringify({ client: clientId(), path: path || sessionPath() || undefined }),
      keepalive: true,
    }).catch(() => {});
  } catch (e) { /* ignore */ }
  if (!path || docSession === null || (docSession && docSession.path === path)) {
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
    await openDocSession(newPath);
    deltaPending = null;
    if (typeof savedLf === 'string') {
      docSession.mirrorLen = savedLf.length;
      if (ed.view.state.doc.toString() !== savedLf) deltaBaseUnknown = true;
    } else {
      const mirror = await readSessionText(null, 0);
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

async function api(url, body, timeoutMs = 0, outerCtl = null) {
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
    if (!res.ok) { const err = new Error(data.error || res.statusText); err.status = res.status; err.data = data; throw err; }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('The server took too long to answer');
    throw err;
  } finally { clearTimeout(timer); }
}

const diag = { err: '', shown: false };

async function detectServer() {
  diag.err = '';
  if (/^(https?|mdeditor):$/.test(location.protocol)) {
    try { serverRoot = (await api('/api/ping')).root; } catch (e) { serverRoot = null; diag.err = e.message || String(e); }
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

/* ---------- "Why isn't it linked?" panel ---------- */
const diagEl = $('#diag');
function diagReport() {
  const rows = [
    ['Page address', location.protocol === 'file:' ? location.href : location.origin],
    ['Rust helper', serverRoot ? `running (root ${serverRoot})` : `not reachable${diag.err ? ': ' + diag.err : ''}`],
    ['Linked file', link ? link.name : 'none'],
  ];
  let verdict;
  if (link) verdict = `All good: Save overwrites ${link.name}.`;
  else if (serverRoot) verdict = 'Ready. Open a file from Sturdy Editor.app to link it.';
  else if (location.protocol === 'file:') verdict = 'This page was opened straight from disk, so the Rust helper cannot be reached. Open it from Sturdy Editor.app.';
  else if (diag.err) verdict = `The page could not use the Rust helper: ${diag.err}`;
  else verdict = 'The Rust helper did not answer. Restart Sturdy Editor.app.';
  return { rows, verdict };
}

function openDiag(auto = false) {
  if (auto) { if (diag.shown) return; diag.shown = true; }
  const { rows, verdict } = diagReport();
  diagEl.replaceChildren();
  const h = document.createElement('h2'); h.textContent = 'File link status';
  const p = document.createElement('p'); p.className = 'verdict'; p.textContent = verdict;
  const dl = document.createElement('dl');
  rows.forEach(([k, v]) => {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    dl.append(dt, dd);
  });
  const bar = document.createElement('div'); bar.className = 'diag-actions';
  const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = 'Copy report';
  copy.addEventListener('click', () => copyText(rows.map((r) => r.join(': ')).join('\n') + '\n' + verdict).then(() => { copy.textContent = 'Copied'; }));
  const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Close';
  close.addEventListener('click', () => { diagEl.hidden = true; });
  bar.append(copy, close);
  diagEl.append(h, p, dl, bar);
  diagEl.hidden = false;
}
chipEl.addEventListener('click', () => openDiag(false));
chipEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDiag(false); } });
