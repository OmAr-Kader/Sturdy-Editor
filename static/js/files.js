// static/js/files.js

/* Save, export, open and drag & drop.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

const withEol = (text) => (crlf ? text.replace(/\n/g, '\r\n') : text);

function markSaved() {
  dirty = bigMode ? false : lfText(ed.getValue()) !== baseline;   // text typed during the save stays Unsaved
  showLink();
  const where = link ? fullPath(link.path) : '';
  setStatus(`Saved to ${where} at ${clock()}`);
}

async function writeLinked(text) {
  let data = null;
  try { data = await api('/api/save', { path: link.path, content: text }); }
  catch (err) {
    if (err.data && err.data.outside) { askAllow(link.path, () => writeLinked(text)); return; }
    throw err;
  }
  if (bigMode) {
    // The file on disk now holds exactly this text; keep the (large) baseline in memory so Compare
    // refreshes without re-reading it. A big-file Save in Compare recomputes through the worker.
    baseline = lfText(text);
    baselineMtime = data.mtime || null;
    if (app.dataset.view === 'compare') refreshCompare();
  } else {
    setBaseline(lfText(text), data.mtime || null);
  }
  markSaved();
}

async function saveAsServer(text) {
  let wanted, overwrite = false;
  if (dialogOpen) return;
  dialogOpen = true;
  try {
    const r = await api('/api/picksave', { name: safeName() + '.' + docExt, ext: docExt });
    if (r.cancelled) return;
    wanted = r.path;
    overwrite = !r.appended;   // the OS panel already asked about overwriting this exact name
  } catch (err) {
    if (err.status === 409) return;
    if (!(err.data && err.data.nopicker)) throw err;
    setStatus('No save dialog is available, so the file was not saved', true);
    return;
  } finally { dialogOpen = false; }
  let data;
  try {
    data = await api('/api/saveas', { path: wanted, content: text, overwrite });
  } catch (err) {
    if (err.status !== 409) throw err;
    if (!(await askYesNo('Overwrite file?', `${err.data.path} already exists. Overwrite it?`, 'Overwrite'))) return;
    data = await api('/api/saveas', { path: wanted, content: text, overwrite: true });
  }
  link = { kind: 'server', path: data.path, name: baseName(data.path) };
  setDocExt(extOf(link.name)); render();
  nameInput.value = stripExt(link.name);
  fitName();
  store.set(KEYS.name, nameInput.value);
  if (bigMode) {
    baseline = lfText(text);
    baselineMtime = data.mtime || null;
    if (app.dataset.view === 'compare') refreshCompare();
  } else {
    setBaseline(lfText(text), data.mtime || null);
  }
  setDocReadonly(false);   // the new file holds this text, so it is editable
  markSaved();
}

// Files the helper flagged (binary, UTF-16, malformed UTF-8) open read-only: typing and Save are
// off, Save as… still writes a new file. `docReadonly` also survives the busy read-only state an
// open sets while it works.
let docReadonly = false;
function setDocReadonly(on, reason = '') {
  docReadonly = !!on;
  if (ed) ed.setReadOnly(docReadonly);
  const btn = $('#btnSave');
  if (btn) btn.disabled = docReadonly;
  if (docReadonly) setStatus(reason || 'This file opens read-only.', true);
}

let saving = false;
async function saveMd(saveAs = false) {
  if (saving) return;   // one save at a time; a second request would overwrite the first one's state
  if (docReadonly && !saveAs) {
    setStatus('This file opens read-only — Save as… writes a new file instead.', true);
    return;
  }
  saving = true;
  try {
    const text = withEol(ed.getValue());
    try {
      if (link && !saveAs) return await writeLinked(text);
      if (serverRoot) return await saveAsServer(text);
    } catch (err) {
      console.error('Save failed:', err);
      setStatus(`Could not save: ${err.message || err}`, true);
      return; // never fall back to a silent download after a real error
    }
    download(safeName() + '.' + docExt, text, codeLang ? 'text/plain;charset=utf-8' : 'text/markdown;charset=utf-8');
    setStatus(
      'Not linked to a file, so a copy was downloaded. Click the "Not linked" chip to see how to enable Save in place.',
      true
    );
    openDiag(false);
  } finally {
    saving = false;
  }
}

const EXPORT_CSS = `
:root{color-scheme:light}
body{margin:0;background:#fff;color:#1b2230}
.prose{max-width:74ch;margin:0 auto;padding:40px 24px 80px;font:17px/1.75 Charter,"Iowan Old Style","Palatino Linotype",Georgia,serif;overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.25;margin:1.8em 0 .6em}
.prose h1{font-size:2em}.prose h2{font-size:1.45em;padding-bottom:.3em;border-bottom:1px solid #dde1e8}.prose h3{font-size:1.15em}
.prose p,.prose ul,.prose ol,.prose blockquote,.prose table,.codeblock{margin:0 0 1.1em}
.prose ul,.prose ol{padding-left:1.5em}
.prose a{color:#1f5fd6}.prose img{max-width:100%}
.prose blockquote{padding:.1em 1.1em;color:#667085;border-left:3px solid #1f5fd6}
.prose table{border-collapse:collapse;display:block;overflow-x:auto;font:15px/1.5 system-ui,sans-serif}
.prose th,.prose td{border:1px solid #dde1e8;padding:7px 12px;text-align:left;overflow-wrap:break-word}.prose th{background:#eceff5;white-space:nowrap}
.prose :not(pre)>code{font:.86em ui-monospace,"SF Mono",Menlo,Consolas,monospace;background:#eceff5;padding:.14em .4em;border-radius:5px}
.codeblock{border:1px solid #dde1e8;border-radius:10px;overflow:hidden;background:#f3f5f9;font-family:system-ui,sans-serif}
.codehead{padding:5px 12px;background:#e9edf4;border-bottom:1px solid #dde1e8;font:12px ui-monospace,Menlo,Consolas,monospace;color:#667085}
.codeblock pre{margin:0;padding:14px 16px;overflow-x:auto;font:13.5px/1.65 ui-monospace,"SF Mono",Menlo,Consolas,monospace;tab-size:2}
.codeblock pre code{font:inherit;background:none;padding:0}
.token.comment,.token.prolog,.token.doctype,.token.cdata{color:#7a8497;font-style:italic}
.token.punctuation{color:#5b6577}
.token.property,.token.tag,.token.constant,.token.symbol{color:#0a7c7c}
.token.boolean,.token.number{color:#b35900}
.token.selector,.token.attr-name,.token.string,.token.char,.token.builtin,.token.inserted{color:#1a7f37}
.token.operator,.token.entity,.token.url{color:#3b6ea5}
.token.atrule,.token.attr-value,.token.keyword{color:#8250df}
.token.function,.token.class-name{color:#0b61c4}
.token.regex,.token.important,.token.variable,.token.deleted{color:#c4302b}
.token.macro,.token.attribute,.token.annotation,.token.lifetime-annotation,.token.label{color:#946a00}
.token.important,.token.bold{font-weight:700}`;

let exportFrame = null;
function exportBodyHtml() {
  const clone = preview.cloneNode(true);
  clone.querySelectorAll('.copy').forEach((b) => b.remove());
  // players back to plain elements with the source paths exactly as written in the Markdown
  clone.querySelectorAll('.media').forEach((w) => {
    const kind = w.dataset.kind;
    const el = document.createElement(kind === 'video' ? 'video' : 'img');
    el.setAttribute('src', w.dataset.orig);
    if (kind === 'video') el.controls = true; else el.alt = w.dataset.alt || '';
    w.replaceWith(el);
  });
  return clone.innerHTML;
}

// Server-backed export assembles the document in Rust and downloads it directly from the
// response. The page never creates the final HTML string, a Blob, or an object URL.
function submitExport(bodyHtml) {
  if (!exportFrame) {
    exportFrame = document.createElement('iframe');
    exportFrame.name = 'md-editor-export';
    exportFrame.hidden = true;
    document.body.appendChild(exportFrame);
  }
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/api/export';
  form.target = exportFrame.name;
  form.hidden = true;
  const add = (name, value) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  };
  add('title', safeName());
  add('filename', safeName() + '.html');
  add('body', bodyHtml);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

function exportHtml() {
  const bodyHtml = exportBodyHtml();
  if (serverRoot) return submitExport(bodyHtml);
  const title = escapeHtml(safeName());
  const doc =
    '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    `<title>${title}</title>\n<style>${EXPORT_CSS}</style>\n</head>\n<body>\n` +
    `<article class="prose">\n${bodyHtml}\n</article>\n</body>\n</html>\n`;
  download(safeName() + '.html', doc, 'text/html;charset=utf-8');
}

const lfText = (t) => t.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

// Small helper for the floating panel (shared with the status panel)
function panel(title, lines, buttons) {
  diagEl.replaceChildren();
  const h = document.createElement('h2'); h.textContent = title;
  diagEl.append(h);
  lines.forEach((t) => { const p = document.createElement('p'); p.className = 'verdict'; p.textContent = t; diagEl.append(p); });
  const bar = document.createElement('div'); bar.className = 'diag-actions';
  buttons.forEach(([label, fn, primary]) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    if (primary) b.className = 'btn-primary';
    b.addEventListener('click', fn);
    bar.append(b);
  });
  diagEl.append(bar);
  diagEl.hidden = false;
  return bar;
}
const closePanel = () => { diagEl.hidden = true; };

// Promise-based replacement for confirm(): a WKWebView returns false for confirm() unless the app implements the dialog.
function askYesNo(title, message, okLabel = 'OK') {
  return new Promise((resolve) => {
    const done = (v) => { closePanel(); resolve(v); };
    panel(title, [message], [[okLabel, () => done(true), true], ['Cancel', () => done(false)]]);
  });
}

// The name the editor's language detection runs on: the linked file, or "untitled.<docExt>".
// The CODE_EXTS map above stays the source of truth for which files open as code; the actual
// language NAME is resolved by the wrapper's detectLanguage() from this file name.
function editorFilename() {
  return link ? link.name : (nameInput.value.trim() || 'untitled') + '.' + docExt;
}

// Switches between Markdown mode (editor + preview) and code mode (editor only) by file extension.
// Does not repaint: callers run render() afterwards.
function setDocExt(ext) {
  docExt = isKnownExt(ext) ? ext : 'md';
  codeLang = CODE_EXTS[docExt] || null;
  app.dataset.mode = codeLang ? 'code' : 'md';
  extEl.textContent = '.' + docExt;
  saveBtn.textContent = codeLang ? 'Save' : 'Save .md';
  ed.setPlaceholder(codeLang ? '' : 'Write Markdown here…');
  ed.view.contentDOM.setAttribute('aria-label', codeLang ? 'Source code' : 'Markdown source');
  hintEl.innerHTML = codeLang
    ? 'Ctrl/Cmd: <b>S</b> save · <b>Shift+S</b> save as · Tab indents'
    : MD_HINT;
  hintEl.title = hintEl.textContent;
  ed.setLanguage(null, editorFilename());   // CodeMirror re-detects the language from the file name
  store.set(KEYS.ext, docExt);
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
}

// One place that puts a document into the editor and links it to its file (when known).
const LONG_LINE = 16 * 1024;

// Lean mode is decided before the document reaches CodeMirror: byte size and the longest line.
function longestLine(text) {
  let max = 0, start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      if (i - start > max) max = i - start;
      start = i + 1;
    }
  }
  return max;
}

function loadOptionsFor(meta, text) {
  const bytes = meta && typeof meta.bytes === 'number' ? meta.bytes : text.length;
  const maxLine = meta && typeof meta.max_line === 'number' ? meta.max_line : longestLine(text);
  const longLine = maxLine > LONG_LINE;
  const options = {
    lean: bytes >= BIG_LIMIT,
    syntaxHighlighting: true,   // colour at every size; CM6 only highlights the viewport
  };
  // Only override these when the file needs it; otherwise keep the user's current wrapping/language.
  if (longLine) {
    options.language = 'text';   // one enormous line: parsing it is the stall, not the size
    options.lineWrapping = false;
  }
  return options;
}

async function applyDocument(original, fileName, newLink, mtime = null, alreadyLoaded = false, openedCrlf = false, meta = null, flags = null) {
  pauseCursorTracking();
  link = newLink;
  baseline = newLink && !alreadyLoaded && original.length < BIG_LIMIT ? lfText(original) : null;
  baselineMtime = mtime;
  setDocExt(extOf(fileName));
  crlf = alreadyLoaded ? openedCrlf : /\r\n/.test(original);
  dirty = false;
  // Fresh document: fresh undo history (the wrapper's loadDocument), language re-detected from the name.
  // For the big path, `original` is the text the chunked reader assembled. Drop any cached history
  // from the previous document so a reload cannot bring it back.
  ed.loadDocument(original.replace(/^\uFEFF/, ''), fileName, loadOptionsFor(meta, original));
  store.set(KEYS.state, '');
  setBigMode(ed.view.state.doc.length >= BIG_LIMIT);
  setDocReadonly(!!(flags && flags.readonly), (flags && flags.reason) || '');
  nameInput.value = stripExt(fileName);
  fitName();
  resetScroll();
  render();
  updateStats();
  scheduleSave();
  showLink();
  if (newLink && !docReadonly) {
    closePanel();
    setStatus(`Linked to ${newLink.kind === 'server' ? fullPath(newLink.path) : newLink.name} — Save overwrites it`);
  }
  // Already in Compare: refreshView() sees no view change, so repaint against the new baseline here.
  // A large document has no baseline yet; read it now so the original side is the new file, not the
  // previous one.
  if (app.dataset.view === 'compare') {
    if (baseline === null) await ensureBaseline();
    refreshCompare();
  }
  await restoreCursorPosition();
}

let openToken = 0;

async function openDocument(path) {
  const token = ++openToken;
  app.dataset.busy = 'false';
  const meta = await api('/api/filemeta', { path }, 8000);
  if (token !== openToken) return;
  const newLink = { kind: 'server', path: meta.path, name: meta.name };
  if (meta.bytes >= BIG_LIMIT) {
    // Establish the real file mode before any source is shown: .log opens as log, never as the
    // previous tab's Markdown mode while progressive loading is under way.
    link = newLink;
    setDocExt(extOf(meta.name));
    app.dataset.busy = 'true';
    ed.setReadOnly(true);
    applyView('edit', false);   // the old document (read-only) stays visible; Compare cannot be typed into meanwhile
    setStatus(`Preparing ${meta.name}…`);
    try {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const loaded = await readDocumentIncrementally(path, meta);   // chunked /api/readrange
      if (token !== openToken) return;
      // One frame with the finished text ready, then a single loadDocument swap.
      setStatus(`Preparing ${meta.name}…`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await applyDocument(loaded.text, meta.name, newLink, meta.mtime || null, true, loaded.crlf, meta, loaded);
    } finally {
      if (token === openToken) {
        app.dataset.busy = 'false';
        ed.setReadOnly(docReadonly);
      }
    }
  } else {
    const rd = await api('/api/read', { path }, 8000);
    if (token !== openToken) return;
    await applyDocument(rd.content, meta.name, newLink, meta.mtime || null, false, false, meta, rd);
  }
}

// Permission step for a file outside the folder the server watches (e.g. an external drive).
// The server remembers the answer, so this is asked once per file.
function askAllow(p, then) {
  panel('Allow access to this file?',
    [`${fullPath(p)}\nis outside ${serverRoot || 'your home folder'}. Allow Sturdy Editor to read it and save changes to it? You will not be asked again for this file.`],
    [
      ['Allow', async () => {
        try { await api('/api/allow', { path: p }, 8000); closePanel(); await then(); }
        catch (err) { setStatus(`Could not allow: ${err.message}`, true); }
      }, true],
      ['Cancel', closePanel],
    ]);
}

$('#btnSave').addEventListener('click', () => saveMd(false));
$('#btnExport').addEventListener('click', exportHtml);

document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
    ev.preventDefault();
    saveMd(ev.shiftKey);
  }
});

window.addEventListener('beforeunload', (ev) => {
  if (dirty && link) { ev.preventDefault(); ev.returnValue = ''; }
});

// Files are opened by Sturdy Editor.app (toolbar, ⌘O, drop). If one still reaches the page, WebKit would navigate to it
// (or paste its path into the text), replacing the editor. Swallow it.
const hasFiles = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
window.addEventListener('dragover', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
window.addEventListener('drop', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
