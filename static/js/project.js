// static/js/project.js

/* Project folders: the collapsible tree sidebar, folder/file context menu, and path updates
   across tabs. Classic script: top-level names are shared with the other files in static/js. */
'use strict';

const projectBtn = $('#btnProject');
const projectSidebar = $('#projectSidebar');
const projectHead = $('#projectHead');
const projectTreeEl = $('#projectTree');
const workspaceEl = $('#workspace');
const projectGrip = $('#projectGrip');

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 420;
const SIDEBAR_DEFAULT = 240;
let projectSidebarWidth = SIDEBAR_DEFAULT;
let sidebarDragging = false;

let projectRoot = null;
let projectSidebarOpen = false;
let expandedPaths = new Set();
let selectedTreePath = null;
let selectedPaths = new Set();  // multi-selection (click / Cmd-click / Shift-click)
let selectionAnchorPath = null;
let dirCache = new Map();       // absolute dir -> [{ name, type, path }]
let entryIndex = new Map();     // absolute path -> { name, type, path }
let iconCache = new Map();      // theme|kind|name -> { glyph, color }
let ctxMenuEl = null;
let confirmEl = null;
let contextTargetPath = null;
let renameEditor = null;        // { ent, input, row, done }
let renderSeq = 0;

const joinPath = (dir, name) => (dir === '/' ? '/' + name : dir.replace(/\/+$/, '') + '/' + name);
const projectName = (p) => (p || '').replace(/\/+$/, '').split('/').pop() || p || '';
const isDarkTheme = () => document.documentElement.dataset.theme === 'dark';
const expandedKey = (root) => 'sturdyEditor.expanded.' + root;

function loadExpanded(root) {
  try {
    const arr = JSON.parse(store.get(expandedKey(root)) || '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (e) { return new Set(); }
}

function saveExpanded() {
  if (!projectRoot) return;
  store.set(expandedKey(projectRoot), JSON.stringify([...expandedPaths]));
}

function postToApp(msg) {
  try {
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.mdProject) {
      window.webkit.messageHandlers.mdProject.postMessage(msg);
    }
  } catch (e) { /* plain browser: no native app bridge */ }
}

function sidebarMaxWidth() {
  return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(window.innerWidth * 0.45)));
}
function renderSidebarWidth() {
  if (!workspaceEl) return;
  const shown = Math.max(SIDEBAR_MIN, Math.min(sidebarMaxWidth(), projectSidebarWidth));
  workspaceEl.style.setProperty('--sw', shown + 'px');
}
function setSidebarWidth(width, persist = true) {
  const n = Number(width);
  if (!Number.isFinite(n)) return;
  projectSidebarWidth = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(n)));
  renderSidebarWidth();
  if (persist) store.set(KEYS.sidebarWidth, String(projectSidebarWidth));
}
function loadSidebarWidth() {
  const stored = parseInt(store.get(KEYS.sidebarWidth) || '', 10);
  projectSidebarWidth = Number.isFinite(stored)
    ? Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, stored))
    : SIDEBAR_DEFAULT;
  renderSidebarWidth();
}

function updateProjectUI() {
  const show = !!projectRoot && !!serverRoot;
  const visible = show && projectSidebarOpen;
  projectBtn.hidden = !show;
  projectSidebar.hidden = !visible;
  if (projectGrip) projectGrip.hidden = !visible;
  projectBtn.setAttribute('aria-pressed', String(!!projectSidebarOpen));
  projectHead.textContent = projectRoot ? projectName(projectRoot) : '';
}

function setSidebarOpen(open) {
  projectSidebarOpen = !!open;
  store.set(KEYS.sidebar, projectSidebarOpen ? '1' : '0');
  updateProjectUI();
}

function clearDirCache() {
  dirCache.clear();
  entryIndex.clear();
}

function clearProject() {
  projectRoot = null;
  expandedPaths = new Set();
  selectedTreePath = null;
  selectedPaths = new Set();
  selectionAnchorPath = null;
  contextTargetPath = null;
  clearDirCache();
  hideContextMenu();
  hideTreeConfirm();
  store.set(KEYS.project, '');
  projectTreeEl.replaceChildren();
  projectHead.textContent = '';
  projectBtn.hidden = true;
  projectSidebar.hidden = true;
  if (projectGrip) projectGrip.hidden = true;
}

/* ---------- Tree loading & rendering ---------- */

async function loadDir(dir) {
  if (dirCache.has(dir)) return dirCache.get(dir);
  try {
    const r = await api('/api/ls', { dir }, 8000);
    const entries = (r.entries || []).map((e) => ({
      name: e.name,
      type: e.type,
      path: e.path || joinPath(dir, e.name),
    }));
    dirCache.set(dir, entries);
    for (const e of entries) entryIndex.set(e.path, e);
    return entries;
  } catch (err) {
    dirCache.set(dir, []);
    if (projectRoot) setStatus(`Could not read folder: ${err.message || err}`, true);
    return [];
  }
}

const iconKey = (name, isDir) => `${isDarkTheme() ? 'd' : 'l'}|${isDir ? 'd' : 'f'}|${name.toLowerCase()}`;
const fallbackIcon = (isDir) => ({ glyph: isDir ? '\u{f115}' : '\u{f15b}', color: '#7e8ea8' });

// Rows paint from the cache; primeIcons() fills it once per directory level.
function applyIcon(el, name, isDir) {
  const info = iconCache.get(iconKey(name, isDir)) || fallbackIcon(isDir);
  el.textContent = info.glyph;
  el.style.color = info.color;
}

// The batch route answers at most 4096 items; a bigger level is split so it keeps its icons.
const ICON_BATCH_MAX = 4096;

// One request per directory level instead of one per row. Failures are not cached, so the next
// render retries — exactly like the old per-row code.
async function primeIcons(entries) {
  const dark = isDarkTheme();
  const want = [];
  const seen = new Set();
  for (const ent of entries) {
    const key = iconKey(ent.name, ent.type === 'dir');
    if (iconCache.has(key) || seen.has(key)) continue;
    seen.add(key);
    want.push({ key, name: ent.name, dir: ent.type === 'dir' });
  }
  for (let i = 0; i < want.length; i += ICON_BATCH_MAX) {
    const chunk = want.slice(i, i + ICON_BATCH_MAX);
    try {
      const r = await api('/api/fileicons', { dark, items: chunk.map((w) => ({ name: w.name, dir: w.dir })) }, 5000);
      const icons = Array.isArray(r.icons) ? r.icons : [];
      chunk.forEach((w, j) => {
        const got = icons[j];
        if (got && typeof got.glyph === 'string' && typeof got.color === 'string') {
          iconCache.set(w.key, { glyph: got.glyph, color: got.color });
        }
      });
    } catch (e) { /* rows fall back to the plain glyph */ }
  }
}

function activeHighlightPaths() {
  if (contextTargetPath) return new Set([contextTargetPath]);
  if (selectedPaths.size) return selectedPaths;
  if (selectedTreePath) return new Set([selectedTreePath]);
  return new Set();
}

function makeTreeRow(ent, depth) {
  const row = document.createElement('div');
  const activePaths = activeHighlightPaths();
  row.className = 'tree-row' + (activePaths.has(ent.path) ? ' selected' : '');
  row.dataset.path = ent.path;
  row.dataset.type = ent.type;
  row.setAttribute('role', 'treeitem');
  row.style.paddingLeft = (8 + depth * 14) + 'px';

  const chevron = document.createElement('span');
  chevron.className = 'tree-chevron' + (ent.type === 'dir' ? (expandedPaths.has(ent.path) ? ' open' : '') : ' leaf');
  chevron.textContent = '▸';

  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  applyIcon(icon, ent.name, ent.type === 'dir');

  const label = document.createElement('span');
  label.className = 'tree-label';
  label.textContent = ent.name;

  row.append(chevron, icon, label);
  row.addEventListener('click', (ev) => {
    if (renameEditor) return;
    ev.stopPropagation();
    hideContextMenu();
    if (ev.shiftKey) {
      ev.preventDefault();
      selectRange(ent.path);
      return;
    }
    if (ev.metaKey || ev.ctrlKey) {
      ev.preventDefault();
      toggleSelection(ent.path);
      return;
    }
    setSingleSelection(ent.path);
    if (ent.type === 'dir') toggleFolder(ent);
    else openTreeFile(ent.path);
  });
  row.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (renameEditor) return;
    showContextMenu(ent, ev.clientX, ev.clientY);
  });
  return row;
}

async function appendEntries(parent, entries, depth) {
  await primeIcons(entries);
  for (const ent of entries) {
    parent.append(makeTreeRow(ent, depth));
    if (ent.type === 'dir' && expandedPaths.has(ent.path)) {
      const children = await loadDir(ent.path);
      const sub = document.createElement('div');
      sub.className = 'tree-children';
      await appendEntries(sub, children, depth + 1);
      parent.append(sub);
    }
  }
}

async function renderTree() {
  if (!projectRoot) { projectTreeEl.replaceChildren(); return; }
  const seq = ++renderSeq;
  const root = projectRoot;
  const entries = await loadDir(root);
  if (seq !== renderSeq || projectRoot !== root) return;
  projectTreeEl.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = 'No supported files';
    projectTreeEl.append(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  await appendEntries(frag, entries, 0);
  if (seq !== renderSeq || projectRoot !== root) return;
  projectTreeEl.append(frag);
}

function updateSelection() {
  const activePaths = activeHighlightPaths();
  projectTreeEl.querySelectorAll('.tree-row').forEach((row) => {
    row.classList.toggle('selected', activePaths.has(row.dataset.path));
  });
}

function clearSelection() {
  selectedPaths = new Set();
  selectionAnchorPath = null;
  updateSelection();
}

function setSingleSelection(path) {
  selectedPaths = new Set([path]);
  selectionAnchorPath = path;
  updateSelection();
}

function toggleSelection(path) {
  if (selectedPaths.has(path)) selectedPaths.delete(path);
  else selectedPaths.add(path);
  selectionAnchorPath = selectedPaths.size ? path : null;
  updateSelection();
}

function selectRange(path) {
  const rows = Array.from(projectTreeEl.querySelectorAll('.tree-row'));
  const paths = rows.map((r) => r.dataset.path);
  const anchor = selectionAnchorPath || selectedTreePath || path;
  const a = paths.indexOf(anchor);
  const b = paths.indexOf(path);
  if (a < 0 || b < 0) {
    setSingleSelection(path);
    return;
  }
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  selectedPaths = new Set(paths.slice(lo, hi + 1));
  updateSelection();
}

function selectedEntries() {
  const out = [];
  for (const p of selectedPaths) {
    const ent = entryIndex.get(p);
    if (ent) out.push(ent);
  }
  return out;
}

function toggleFolder(ent) {
  if (expandedPaths.has(ent.path)) {
    expandedPaths.delete(ent.path);
    // Do not keep hidden rows selected after collapsing their folder.
    selectedPaths = new Set([...selectedPaths].filter((p) => !pathMatches(p, ent.path, true)));
    if (selectionAnchorPath && pathMatches(selectionAnchorPath, ent.path, true)) selectionAnchorPath = null;
  } else {
    expandedPaths.add(ent.path);
  }
  saveExpanded();
  renderTree();
}

async function openTreeFile(path) {
  if (link && fullPath(link.path) === path && docReady) {
    selectedTreePath = path;
    updateSelection();
    ed.focus();
    return;
  }
  if (dirty && link && !(await askYesNo(
    'Unsaved changes',
    `You have unsaved changes in ${link.name}.\nOpen ${baseName(path)} anyway?`,
    'Open anyway'
  ))) return;
  try {
    await openDocument(path);
    selectedTreePath = path;
    selectedPaths = new Set([path]);
    selectionAnchorPath = path;
    updateSelection();
  } catch (err) {
    setStatus(`Could not open ${baseName(path)}: ${err.message || err}`, true);
  }
}

async function revealInTree(path, expand = true) {
  if (!projectRoot || !path) return;
  const root = projectRoot;
  const isUnder = path === root || path.startsWith(root + '/');
  if (!isUnder) return;
  if (expand) {
    const rel = path.slice(root.length).replace(/^\/+/, '');
    if (rel) {
      const parts = rel.split('/');
      let cur = root;
      for (const part of parts) {
        cur = joinPath(cur, part);
        expandedPaths.add(cur);
      }
      saveExpanded();
    }
  }
  selectedTreePath = path;
  selectedPaths = new Set([path]);
  selectionAnchorPath = path;
  await renderTree();
  const row = Array.from(projectTreeEl.querySelectorAll('.tree-row')).find((r) => r.dataset.path === path);
  if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
}

/* ---------- Context menu ---------- */

function hideContextMenu() {
  if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  if (contextTargetPath !== null) {
    contextTargetPath = null;
    updateSelection();
  }
}

function showContextMenu(ent, x, y) {
  hideContextMenu();
  const multi = selectedPaths.size > 1 && selectedPaths.has(ent.path);
  if (!multi) {
    contextTargetPath = ent.path;
    updateSelection();
  }
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.setAttribute('role', 'menu');
  const add = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      hideContextMenu();
      await fn();
    });
    menu.append(b);
  };
  if (multi) {
    add('Open in new tab', () => openEntriesInNewTabs(selectedEntries()));
    add('Delete', () => deleteTreeEntries(selectedEntries()), 'danger');
  } else {
    add('Open in new tab', () => openInNewTab(ent));
    add('Reveal in Finder', () => revealInFinder(ent));
    const sep = document.createElement('div');
    sep.className = 'ctx-sep';
    menu.append(sep);
    add('Rename', () => startTreeRename(ent));
    add('Delete', () => deleteTreeEntry(ent), 'danger');
  }
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 8)) + 'px';
  ctxMenuEl = menu;
}

function normalizeEntries(ents) {
  const sorted = [...ents].sort((a, b) => a.path.length - b.path.length);
  const kept = [];
  for (const ent of sorted) {
    if (kept.some((k) => k.type === 'dir' && pathMatches(ent.path, k.path, true))) continue;
    kept.push(ent);
  }
  return kept;
}

async function openInNewTab(ent) {
  if (!projectRoot) return;
  if (ent.type === 'file' && link && fullPath(link.path) === ent.path && dirty) {
    try { await syncSessionForSave(); } catch (e) { /* the new tab will still open */ }
  }
  const msg = {
    type: 'openInNewTab',
    project: projectRoot,
    file: ent.type === 'file' ? ent.path : '',
    reveal: ent.type === 'dir' ? ent.path : '',
  };
  if (ent.type === 'file') msg.cloneFrom = clientId();
  postToApp(msg);
}

async function openEntriesInNewTabs(ents) {
  if (!projectRoot || !ents.length) return;
  const list = normalizeEntries(ents);
  if (list.some((ent) => ent.type === 'file' && link && fullPath(link.path) === ent.path && dirty)) {
    try { await syncSessionForSave(); } catch (e) { /* the new tabs will still open */ }
  }
  for (const ent of list) {
    const msg = {
      type: 'openInNewTab',
      project: projectRoot,
      file: ent.type === 'file' ? ent.path : '',
      reveal: ent.type === 'dir' ? ent.path : '',
    };
    if (ent.type === 'file') msg.cloneFrom = clientId();
    postToApp(msg);
  }
  clearSelection();
}

async function revealInFinder(ent) {
  try { await api('/api/reveal', { path: ent.path }, 8000); }
  catch (err) { setStatus(`Could not reveal in Finder: ${err.message || err}`, true); }
}

/* ---------- Inline rename ---------- */

function startTreeRename(ent) {
  if (renameEditor) return;
  const row = Array.from(projectTreeEl.querySelectorAll('.tree-row')).find((r) => r.dataset.path === ent.path);
  if (!row) return;
  const label = row.querySelector('.tree-label');
  if (!label) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-rename';
  input.value = ent.name;
  input.setAttribute('aria-label', `Rename ${ent.name}`);
  label.replaceWith(input);
  const dot = ent.type === 'file' ? ent.name.lastIndexOf('.') : -1;
  input.focus();
  input.setSelectionRange(0, dot > 0 ? dot : ent.name.length);
  const editor = { ent, input, row, done: false };
  renameEditor = editor;

  const finish = async (commit) => {
    if (editor.done) return;
    editor.done = true;
    renameEditor = null;
    if (!commit) { renderTree(); return; }
    const newName = input.value.trim();
    if (!newName || newName === ent.name) { renderTree(); return; }
    try {
      const check = await api('/api/namecheck', { path: ent.path, base: newName, ext: '' }, 5000);
      if (!check.ok) { setStatus(check.problem, true); renderTree(); return; }
      if (check.exists) { setStatus('A file or folder with that name already exists', true); renderTree(); return; }
      const data = await api('/api/rename', { path: ent.path, newName: check.name }, 8000);
      await applyPathRename(ent.path, data.abs, !!data.isDir, true);
      setStatus(`Renamed to ${newName}`);
    } catch (err) {
      setStatus(`Could not rename: ${err.message || err}`, true);
      renderTree();
    }
  };

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    ev.stopPropagation();
  });
  input.addEventListener('click', (ev) => ev.stopPropagation());
  input.addEventListener('blur', () => finish(true));
}

/* ---------- Delete (move to Trash) ---------- */

function hideTreeConfirm() {
  if (confirmEl) { confirmEl.remove(); confirmEl = null; }
}

function confirmTrash(ents, hasUnsaved) {
  const list = Array.isArray(ents) ? ents : [ents];
  const single = list.length === 1;
  const label = single ? `Move “${list[0].name}” to Trash?` : `Move ${list.length} items to Trash?`;
  return new Promise((resolve) => {
    hideTreeConfirm();
    const box = document.createElement('div');
    box.className = 'tree-confirm';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', single ? `Move ${list[0].name} to Trash` : `Move ${list.length} items to Trash`);

    const msg = document.createElement('div');
    msg.className = 'tree-confirm-msg';
    msg.textContent = label + (hasUnsaved ? ' This file has unsaved changes in this tab.' : '');

    const actions = document.createElement('div');
    actions.className = 'tree-confirm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const trash = document.createElement('button');
    trash.type = 'button';
    trash.className = 'danger';
    trash.textContent = 'Move to Trash';
    actions.append(cancel, trash);
    box.append(msg, actions);
    document.body.append(box);

    const anchorPath = list[0] && list[0].path;
    const row = anchorPath
      ? Array.from(projectTreeEl.querySelectorAll('.tree-row')).find((r) => r.dataset.path === anchorPath)
      : null;
    const rect = (row || projectSidebar).getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    let left = rect.right + 8;
    if (left + boxRect.width > window.innerWidth - 8) left = Math.max(8, rect.left - boxRect.width - 8);
    let top = rect.top;
    if (top + boxRect.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - boxRect.height - 8);
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    confirmEl = box;

    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
      hideTreeConfirm();
      resolve(ok);
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); }
      else if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); finish(true); }
    };
    const onDown = (ev) => {
      if (confirmEl && !confirmEl.contains(ev.target)) finish(false);
    };
    cancel.addEventListener('click', () => finish(false));
    trash.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    trash.focus();
  });
}

async function deleteTreeEntries(ents) {
  const list = normalizeEntries(ents);
  if (!list.length) return;
  const linked = link && list.some((ent) => pathMatches(fullPath(link.path), ent.path, ent.type === 'dir'));
  if (!(await confirmTrash(list, !!(linked && dirty)))) return;
  let failed = null;
  let moved = 0;
  for (const ent of list) {
    try {
      await api('/api/trash', { path: ent.path }, 15000);
      await applyPathDelete(ent.path, ent.type === 'dir', true);
      moved++;
    } catch (err) {
      failed = err;
    }
  }
  if (failed) setStatus(`Could not move some items to Trash: ${failed.message || failed}`, true);
  else setStatus(list.length === 1 ? `Moved ${list[0].name} to Trash` : `Moved ${list.length} items to Trash`);
}

async function deleteTreeEntry(ent) {
  await deleteTreeEntries([ent]);
}

/* ---------- Path updates (rename/delete) across tabs & storage ---------- */

function mapPath(p, oldAbs, newAbs, isDir) {
  if (p === oldAbs) return newAbs;
  if (isDir && p.startsWith(oldAbs + '/')) return newAbs + p.slice(oldAbs.length);
  return p;
}

function pathMatches(p, target, isDir) {
  return p === target || (isDir && p.startsWith(target + '/'));
}

function updateStoredPathsForRename(oldAbs, newAbs, isDir) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key === KEYS.link || key === KEYS.project) continue;
      if (key.startsWith('sturdyEditor.link')) {
        try {
          const meta = JSON.parse(localStorage.getItem(key) || 'null');
          if (meta && meta.kind === 'server' && meta.path) {
            const next = mapPath(meta.path, oldAbs, newAbs, isDir);
            if (next !== meta.path) {
              meta.path = next;
              meta.name = baseName(next);
              localStorage.setItem(key, JSON.stringify(meta));
            }
          }
        } catch (e) { /* ignore malformed */ }
      } else if (key.startsWith('sturdyEditor.project')) {
        const val = localStorage.getItem(key);
        if (val) {
          const next = mapPath(val, oldAbs, newAbs, isDir);
          if (next !== val) localStorage.setItem(key, next);
        }
      } else if (key.startsWith('sturdyEditor.expanded.')) {
        const oldRoot = key.slice('sturdyEditor.expanded.'.length);
        const newRoot = mapPath(oldRoot, oldAbs, newAbs, isDir);
        try {
          const arr = JSON.parse(localStorage.getItem(key) || '[]');
          const nextArr = Array.isArray(arr) ? arr.map((p) => mapPath(p, oldAbs, newAbs, isDir)) : [];
          if (newRoot !== oldRoot) {
            localStorage.removeItem(key);
            localStorage.setItem('sturdyEditor.expanded.' + newRoot, JSON.stringify(nextArr));
          } else if (JSON.stringify(arr) !== JSON.stringify(nextArr)) {
            localStorage.setItem(key, JSON.stringify(nextArr));
          }
        } catch (e) { /* ignore malformed */ }
      }
    }
  } catch (e) { /* storage unavailable */ }
}

function updateStoredPathsForDelete(target, isDir) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key === KEYS.link || key === KEYS.project) continue;
      if (key.startsWith('sturdyEditor.link')) {
        try {
          const meta = JSON.parse(localStorage.getItem(key) || 'null');
          if (meta && meta.kind === 'server' && meta.path && pathMatches(meta.path, target, isDir)) {
            localStorage.removeItem(key);
          }
        } catch (e) { /* ignore malformed */ }
      } else if (key.startsWith('sturdyEditor.project')) {
        const val = localStorage.getItem(key);
        if (val && pathMatches(val, target, isDir)) localStorage.removeItem(key);
      } else if (key.startsWith('sturdyEditor.expanded.')) {
        const oldRoot = key.slice('sturdyEditor.expanded.'.length);
        if (pathMatches(oldRoot, target, isDir)) { localStorage.removeItem(key); continue; }
        try {
          const arr = JSON.parse(localStorage.getItem(key) || '[]');
          if (!Array.isArray(arr)) continue;
          const nextArr = arr.filter((p) => !pathMatches(p, target, isDir));
          if (nextArr.length !== arr.length) localStorage.setItem(key, JSON.stringify(nextArr));
        } catch (e) { /* ignore malformed */ }
      }
    }
  } catch (e) { /* storage unavailable */ }
}

async function applyPathRename(oldAbs, newAbs, isDir, notifyApp) {
  if (!oldAbs || !newAbs || oldAbs === newAbs) return;
  // Expand state (in-memory and persisted).
  const nextExpanded = new Set();
  for (const p of expandedPaths) nextExpanded.add(mapPath(p, oldAbs, newAbs, isDir));
  const oldRoot = projectRoot;
  if (projectRoot && pathMatches(projectRoot, oldAbs, isDir)) {
    projectRoot = mapPath(projectRoot, oldAbs, newAbs, isDir);
    store.set(KEYS.project, projectRoot);
    try { localStorage.removeItem(expandedKey(oldRoot)); } catch (e) { /* ignore */ }
  }
  expandedPaths = nextExpanded;
  saveExpanded();
  if (selectedTreePath) selectedTreePath = mapPath(selectedTreePath, oldAbs, newAbs, isDir);
  if (selectedPaths.size) {
    selectedPaths = new Set([...selectedPaths].map((p) => mapPath(p, oldAbs, newAbs, isDir)));
  }
  if (selectionAnchorPath) selectionAnchorPath = mapPath(selectionAnchorPath, oldAbs, newAbs, isDir);

  // Current tab's linked document follows the renamed file/folder.
  if (link) {
    const oldFull = fullPath(link.path);
    if (pathMatches(oldFull, oldAbs, isDir)) {
      const next = mapPath(oldFull, oldAbs, newAbs, isDir);
      link = { kind: 'server', path: next, name: baseName(next) };
      if (docSession) docSession.path = next;
      setDocExt(extOf(link.name));
      nameInput.value = stripExt(link.name);
      fitName();
      store.set(KEYS.name, nameInput.value);
      resetRenameState();
      showLink();
      updateTitle();
      render();
      if (app.dataset.view === 'compare') refreshCompare();
    }
  }

  updateStoredPathsForRename(oldAbs, newAbs, isDir);
  clearDirCache();
  updateProjectUI();
  if (projectRoot) await renderTree();
  if (notifyApp) postToApp({ type: 'pathRenamed', oldPath: oldAbs, newPath: newAbs, isDir });
}

async function applyPathDelete(target, isDir, notifyApp) {
  if (!target) return;
  // Expand state.
  expandedPaths = new Set([...expandedPaths].filter((p) => !pathMatches(p, target, isDir)));
  if (projectRoot && pathMatches(projectRoot, target, isDir)) {
    const oldRoot = projectRoot;
    try { localStorage.removeItem(expandedKey(oldRoot)); } catch (e) { /* ignore */ }
    clearProject();
  } else {
    saveExpanded();
  }
  if (selectedTreePath && pathMatches(selectedTreePath, target, isDir)) selectedTreePath = null;
  if (selectedPaths.size) {
    selectedPaths = new Set([...selectedPaths].filter((p) => !pathMatches(p, target, isDir)));
    if (!selectedPaths.size) selectionAnchorPath = null;
  }
  if (selectionAnchorPath && pathMatches(selectionAnchorPath, target, isDir)) selectionAnchorPath = null;

  // Current tab's linked document: keep the text as an unlinked draft so nothing is lost.
  if (link && pathMatches(fullPath(link.path), target, isDir)) {
    link = null;
    sessionEpoch++;
    docSession = null;
    lastAckedRev = null;
    deltaPending = null;
    deltaBaseUnknown = false;
    dirty = true;
    showLink();
    updateTitle();
    setStatus(`Deleted from disk — this tab is no longer linked`, true);
  }

  updateStoredPathsForDelete(target, isDir);
  clearDirCache();
  updateProjectUI();
  if (projectRoot) await renderTree();
  if (notifyApp) postToApp({ type: 'pathDeleted', path: target, isDir });
}

/* ---------- Boot / public hooks ---------- */

async function setProject(path, opts = {}) {
  const raw = String(path || '');
  const root = raw === '/' ? '/' : raw.replace(/\/+$/, '');
  if (!root) { clearProject(); return; }
  const changed = projectRoot !== root;
  if (changed) {
    projectRoot = root;
    clearDirCache();
    expandedPaths = loadExpanded(root);
    selectedTreePath = null;
    selectedPaths = new Set();
    selectionAnchorPath = null;
  }
  store.set(KEYS.project, root);
  if (changed) {
    const stored = store.get(KEYS.sidebar);
    setSidebarOpen(stored === null ? true : stored !== '0');
  } else {
    updateProjectUI();
  }
  await renderTree();
  if (opts.reveal) await revealInTree(opts.reveal);
  else if (link) await revealInTree(fullPath(link.path));
}

async function restoreProject() {
  const params = new URLSearchParams(location.search);
  const paramProject = params.get('project');
  const reveal = params.get('reveal');
  const stored = store.get(KEYS.project) || '';
  const root = paramProject || stored;
  if (paramProject) store.set(KEYS.project, paramProject);
  if (root && serverRoot) {
    await setProject(root, { reveal });
  } else {
    projectBtn.hidden = true;
    projectSidebar.hidden = true;
    if (projectGrip) projectGrip.hidden = true;
  }
}

async function refreshProjectTree() {
  if (!projectRoot) return false;
  clearDirCache();
  await renderTree();
  if (selectedPaths.size) {
    selectedPaths = new Set([...selectedPaths].filter((p) => entryIndex.has(p)));
    if (!selectedPaths.size) selectionAnchorPath = null;
  }
  updateSelection();
  return true;
}

window.mdEditorRefreshProject = async () => {
  await refreshProjectTree();
  return true;
};
window.mdEditorPathRenamed = async (oldPath, newPath, isDir) => {
  await applyPathRename(oldPath, newPath, !!isDir, false);
  return true;
};
window.mdEditorPathDeleted = async (path, isDir) => {
  await applyPathDelete(path, !!isDir, false);
  return true;
};
window.mdEditorProjectPath = () => projectRoot;

projectBtn.addEventListener('click', () => {
  if (!projectRoot) return;
  setSidebarOpen(!projectSidebarOpen);
});

loadSidebarWidth();
if (projectGrip && workspaceEl) {
  projectGrip.addEventListener('pointerdown', (ev) => {
    if (ev.button !== undefined && ev.button !== 0) return;
    sidebarDragging = true;
    workspaceEl.classList.add('dragging');
    if (projectGrip.setPointerCapture) {
      try { projectGrip.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    }
  });
  window.addEventListener('pointermove', (ev) => {
    if (!sidebarDragging) return;
    const rect = workspaceEl.getBoundingClientRect();
    setSidebarWidth(ev.clientX - rect.left);
  });
  const endSidebarDrag = (ev) => {
    if (!sidebarDragging) return;
    sidebarDragging = false;
    workspaceEl.classList.remove('dragging');
    if (ev && ev.pointerId !== undefined && projectGrip.hasPointerCapture &&
        projectGrip.hasPointerCapture(ev.pointerId)) {
      try { projectGrip.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
    }
  };
  window.addEventListener('pointerup', endSidebarDrag);
  window.addEventListener('pointercancel', endSidebarDrag);
  projectGrip.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR_DEFAULT));
  projectGrip.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); setSidebarWidth(projectSidebarWidth - 16); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); setSidebarWidth(projectSidebarWidth + 16); }
    else if (ev.key === 'Home') { ev.preventDefault(); setSidebarWidth(SIDEBAR_DEFAULT); }
  });
  window.addEventListener('resize', renderSidebarWidth);
}

document.addEventListener('click', () => hideContextMenu());
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (ctxMenuEl) { hideContextMenu(); return; }
  if (selectedPaths.size) clearSelection();
});
window.addEventListener('blur', () => hideContextMenu());
window.addEventListener('resize', () => hideContextMenu());
projectTreeEl.addEventListener('scroll', () => hideContextMenu());
projectTreeEl.addEventListener('click', (ev) => {
  if (ev.target.closest('.tree-row') || ev.target.closest('.tree-rename')) return;
  hideContextMenu();
  clearSelection();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && projectRoot) refreshProjectTree();
});

new MutationObserver(() => {
  if (!projectRoot) return;
  iconCache.clear();
  renderTree();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
