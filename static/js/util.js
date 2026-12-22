// static/js/util.js

/* Shared elements, storage and file types.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Elements & storage ---------- */
const $ = (s) => document.querySelector(s);
const app = $('#app');
const edHost = $('#edStack');   // .editor-stack: the CodeMirror 6 editor mounts here (js/editor.js)
const saveBtn = $('#btnSave');
const preview = $('#preview');
const previewPane = $('#previewPane');
const nameInput = $('#docName');
const statsEl = $('#stats');
const savedEl = $('#saved');
const fenceSelect = $('#fence');
const cmpPane = $('#comparePane');
const cmpEl = $('#cmp');
const cmpLabel = $('#cmpLabel');
const cmpCopy = $('#cmpCopy');

/* ---------- Status pill resize animation ----------
   The footer pill is centered and its content changes constantly (stats, link chip, save status).
   Its intrinsic width/height therefore snap on every update, making the whole bar jump. Run the
   DOM update between two measurements and animate the pill from the old size to the new one. */
const statusPill = document.querySelector('.status-in');
let statusResizeTimer = 0;
function animateStatusResize(update) {
  if (!statusPill) { update(); return; }
  const from = statusPill.getBoundingClientRect();
  update();
  clearTimeout(statusResizeTimer);
  // Measure the intrinsic (auto) size with transitions off, then animate from the size on screen.
  statusPill.style.transition = 'none';
  statusPill.style.width = '';
  statusPill.style.height = '';
  const to = statusPill.getBoundingClientRect();
  if (!from.width || (Math.abs(to.width - from.width) < 0.5 && Math.abs(to.height - from.height) < 0.5)) {
    statusPill.style.transition = '';
    statusPill.classList.remove('resizing');
    return;
  }
  statusPill.style.width = from.width + 'px';
  statusPill.style.height = from.height + 'px';
  statusPill.classList.add('resizing');
  statusPill.getBoundingClientRect();   // commit the start size before enabling the transition
  statusPill.style.transition = 'width .22s var(--ease), height .22s var(--ease)';
  statusPill.style.width = to.width + 'px';
  statusPill.style.height = to.height + 'px';
  statusResizeTimer = setTimeout(() => {
    statusPill.style.transition = '';
    statusPill.style.width = '';
    statusPill.style.height = '';
    statusPill.classList.remove('resizing');
  }, 260);
}

/* ---------- The editor handles (created in editor.js / compare.js, used everywhere at call time) ---------- */
var ed = null;    // the CodeMirror 6 editor handle (wrapper API: getValue, loadDocument, view, ...)
var cmp = null;   // the compare view handle, created on first use of the Compare view
// True once the editor holds the tab's real document (not the boot placeholder/empty first paint).
// Suspension, history caching and blank-tab checks must never act on a half-booted editor.
var docReady = false;
var bootComplete = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* The CM6 bundle is an ES module: it loads in parallel with these classic scripts and may finish
   after them (browsers differ on whether deferred classics wait for a pending module graph), so
   the boot in app.js waits on this promise instead of relying on script ordering. */
var cm6Ready = new Promise(function (resolve) {
  if (window.CM6) { resolve(); return; }
  var waited = 0;
  var poll = setInterval(function () {
    waited += 25;
    if (window.CM6) { clearInterval(poll); resolve(); }
    else if (waited >= 4000 && typeof setStatus === 'function') setStatus('Still loading the editor bundle…');
  }, 25);
});

// Sturdy Editor.app opens every tab as /?tab=<id>. Draft, name, view and link are then kept per tab, so
// two tabs never overwrite each other's cache. Without ?tab (plain browser) the keys are unchanged.
const TAB = (new URLSearchParams(location.search).get('tab') || '').replace(/[^\w-]/g, '');
// Sturdy Editor.app passes one id per launch. Cached undo history is tagged with it, so the next launch
// ignores (and drops) history left by the previous run.
const SESSION = (new URLSearchParams(location.search).get('session') || '').replace(/[^\w-]/g, '');
const tk = (k) => (TAB ? `${k}.${TAB}` : k);
const KEYS = { doc: tk('sturdyEditor.doc'), name: tk('sturdyEditor.name'), view: tk('sturdyEditor.view'), link: tk('sturdyEditor.link'), dirty: tk('sturdyEditor.dirty'), docOf: tk('sturdyEditor.docOf'), ext: tk('sturdyEditor.ext'), lineno: tk('sturdyEditor.lineno'), state: tk('sturdyEditor.state'), client: tk('sturdyEditor.client'), project: tk('sturdyEditor.project'), sidebar: tk('sturdyEditor.sidebar'), sidebarWidth: 'sturdyEditor.sidebarWidth', fontSize: 'sturdyEditor.fontSize' };
// Old builds used the `mdEditor.*` prefix. Those drafts are obsolete (the journal is the draft
// now) and a single old draft can fill the whole localStorage quota, making the current tab's
// link/view keys silently fail to persist. In the app (helper mode) the old per-tab localStorage
// document caches are obsolete too. Drop them once at startup.
try {
  const appPage = location.protocol === 'mdeditor:';
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith('mdEditor.') ||
        (appPage && (k.startsWith('sturdyEditor.doc.') || k.startsWith('sturdyEditor.docOf.')))) {
      localStorage.removeItem(k);
    }
  }
} catch (e) { /* storage unavailable */ }

const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) {
    try { localStorage.setItem(k, v); return true; }
    catch (e) {
      // A critical key (link, dirty, view, name, client, ...) must not be lost because undo
      // history from suspended tabs filled the quota: drop cached history and retry once.
      if (!k.includes('sturdyEditor.state')) {
        try {
          for (const key of Object.keys(localStorage)) {
            if (key.includes('sturdyEditor.state.') || key.startsWith('mdEditor.')) localStorage.removeItem(key);
          }
          localStorage.setItem(k, v);
          return true;
        } catch (e2) { /* still full */ }
      }
      return false;
    }
  },
};

/* ---------- Editor font size (⌘+ / ⌘−) ----------
   One global value shared by every tab and file, cached in localStorage so the last size
   survives reloads and relaunches. The CSS variables drive the editor, Compare panes and
   Markdown preview. before/afterFontSizeChange (editor.js) keep CodeMirror's layout and the
   caret stable across the change. */
const FONT_SIZE_DEFAULT = 14;
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 32;
const FONT_SIZE_STEP = 1;
const FONT_SIZE_LINE_RATIO = 24 / 14;

function clampFontSize(size) {
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(size)));
}
function currentFontSize() {
  const saved = parseInt(store.get(KEYS.fontSize), 10);
  return Number.isFinite(saved) ? clampFontSize(saved) : FONT_SIZE_DEFAULT;
}
function applyFontSize(size) {
  const fs = clampFontSize(size);
  const root = document.documentElement.style;
  root.setProperty('--fs', fs + 'px');
  root.setProperty('--lh', Math.round(fs * FONT_SIZE_LINE_RATIO) + 'px');
  root.setProperty('--zoom', String(fs / FONT_SIZE_DEFAULT));
  return fs;
}
function setFontSize(size) {
  const anchor = typeof beforeFontSizeChange === 'function' ? beforeFontSizeChange() : null;
  const fs = applyFontSize(size);
  store.set(KEYS.fontSize, String(fs));
  if (typeof afterFontSizeChange === 'function') afterFontSizeChange(fs, anchor);
  return fs;
}
function zoomFontSize(delta) {
  return setFontSize(currentFontSize() + delta * FONT_SIZE_STEP);
}
applyFontSize(currentFontSize());

// This tab's session id, generated once and kept in localStorage: it identifies the document
// session (and its journal on the helper) across reloads, tab suspension and helper restarts.
let clientIdCache = null;
function clientId() {
  if (!clientIdCache) {
    clientIdCache = store.get(KEYS.client);
    if (!clientIdCache) {
      clientIdCache = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      store.set(KEYS.client, clientIdCache);
    }
  }
  return clientIdCache;
}

const FENCE = '`'.repeat(3);

/* ---------- File types ----------
   Markdown files get the editor + preview. Every other file whose language CodeMirror can colour
   (the same ones the code fences support) opens as a plain, colored code editor with just Edit | Compare
   (no Split / Preview). Keep this list in step with `EXTS` in src/paths.rs and the document types in
   MDEditor/Info.plist. The language NAME for the editor comes from the wrapper's detectLanguage()
   (js/cm6/index.js), which resolves the file name/extension itself. */
const MD_EXTS = ['md', 'markdown', 'mdown', 'txt'];
const CODE_EXTS = {
  py: 'python', pyw: 'python', c: 'c', h: 'c', go: 'go', jsx: 'jsx', tsx: 'tsx',
  kt: 'kotlin', kts: 'kotlin', swift: 'swift', rs: 'rust', java: 'java', dart: 'dart',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json', webmanifest: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
  sh: 'bash', bash: 'bash', zsh: 'bash', command: 'shell', sql: 'sql', css: 'css',
  scss: 'scss', sass: 'sass', less: 'less',
  html: 'markup', htm: 'markup', xhtml: 'markup', xml: 'markup', svg: 'markup',
  plist: 'xml', xsd: 'xml', xsl: 'xml', xib: 'xml', storyboard: 'xml',
  cpp: 'c/c++', cc: 'c/c++', cxx: 'c/c++', hpp: 'c/c++', hh: 'c/c++', hxx: 'c/c++',
  php: 'php', cs: 'c#', scala: 'scala', m: 'objective-c', mm: 'objective-c',
  rb: 'ruby', properties: 'properties', ini: 'properties', cfg: 'properties',
  lua: 'lua', pl: 'perl', pm: 'perl', ps1: 'powershell',
  groovy: 'groovy', gradle: 'groovy', proto: 'protobuf', cmake: 'cmake',
  mdx: 'markdown', diff: 'diff', patch: 'diff', log: 'log',
};
const extOf = (name) => { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };
const isKnownExt = (e) => MD_EXTS.includes(e) || e in CODE_EXTS;
let docExt = 'md';                    // extension of the document being edited (new documents are .md)
let codeLang = null;                  // set when docExt is a code type, otherwise null (Markdown mode)

// The full name shown in the toolbar field. Older builds stored only the base name, so append the
// document extension when the stored name does not already end with a known one.
function fullDocName(name) {
  const n = (name || '').trim();
  if (!n) return 'untitled.' + docExt;
  if (isKnownExt(extOf(n))) return n;
  return (n.replace(/\.+$/, '') || 'untitled') + '.' + docExt;
}

// Identity of the document in this tab, used to reject undo history saved for another file.
// In server mode it is the full link path; in no-server mode docOf holds the same value.
function docIdentity() {
  const id = typeof linkId === 'function' ? linkId() : '';
  return id || store.get(KEYS.docOf) || '';
}
