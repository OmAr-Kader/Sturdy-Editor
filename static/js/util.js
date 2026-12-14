// static/js/util.js

/* Shared elements, storage and file types.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Elements & storage ---------- */
const $ = (s) => document.querySelector(s);
const app = $('#app');
const edHost = $('#edStack');   // .editor-stack: the CodeMirror 6 editor mounts here (js/editor.js)
const extEl = document.querySelector('.file .ext');
const saveBtn = $('#btnSave');
const hintEl = document.querySelector('.status .hint');
const MD_HINT = hintEl.innerHTML;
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

/* ---------- The editor handles (created in editor.js / compare.js, used everywhere at call time) ---------- */
var ed = null;    // the CodeMirror 6 editor handle (wrapper API: getValue, loadDocument, view, ...)
var cmp = null;   // the compare view handle, created on first use of the Compare view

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
const KEYS = { doc: tk('sturdyEditor.doc'), name: tk('sturdyEditor.name'), theme: 'sturdyEditor.theme', view: tk('sturdyEditor.view'), link: tk('sturdyEditor.link'), dirty: tk('sturdyEditor.dirty'), docOf: tk('sturdyEditor.docOf'), ext: tk('sturdyEditor.ext'), lineno: tk('sturdyEditor.lineno'), state: tk('sturdyEditor.state'), client: tk('sturdyEditor.client') };
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
};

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
  json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
  sh: 'bash', bash: 'bash', zsh: 'bash', sql: 'sql', css: 'css',
  html: 'markup', htm: 'markup', xhtml: 'markup', xml: 'markup', svg: 'markup',
  diff: 'diff', patch: 'diff', log: 'log',
};
const extOf = (name) => { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };
const isKnownExt = (e) => MD_EXTS.includes(e) || e in CODE_EXTS;
let docExt = 'md';                    // extension of the document being edited (new documents are .md)
let codeLang = null;                  // set when docExt is a code type, otherwise null (Markdown mode)
