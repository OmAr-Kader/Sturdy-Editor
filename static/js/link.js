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
  // The cached text must belong to exactly this link, otherwise Save could overwrite the wrong file.
  if (link && store.get(KEYS.docOf) !== linkId()) link = null;
  dirty = link ? store.get(KEYS.dirty) === '1' : false;
  persistedLink = link;
  persistReady = true;
  showLink();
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
  // a restored server link must still point at a readable file (server restart / moved file)
  if (link && link.kind === 'server' && serverRoot) {
    try {
      const meta = await api('/api/filemeta', { path: link.path }, 8000);
      if (meta.readonly) setDocReadonly(true, meta.reason);
    }
    catch (e) {
      if (e.data && e.data.outside) { const lp = link.path; showLink(); askAllow(lp, async () => {}); return; }
      if (e.status) { link = null; dirty = false; setStatus(`Previous link was dropped: ${e.message}`, true); }
    }
  }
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
