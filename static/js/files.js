/* Save, export, open and drag & drop.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

const withEol = (text) => (crlf ? text.replace(/\n/g, '\r\n') : text);

function markSaved() {
  dirty = lfText(editor.value) !== baseline;   // text typed during the save stays Unsaved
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
  setBaseline(lfText(text), data.mtime || null);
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
    wanted = prompt(`Save to (path relative to ${serverRoot}):`, safeName() + '.' + docExt);   // no OS dialog available
    if (!wanted) return;
  } finally { dialogOpen = false; }
  let data;
  try {
    data = await api('/api/saveas', { path: wanted, content: text, overwrite });
  } catch (err) {
    if (err.status !== 409) throw err;
    if (!confirm(`${err.data.path} already exists. Overwrite it?`)) return;
    data = await api('/api/saveas', { path: wanted, content: text, overwrite: true });
  }
  link = { kind: 'server', path: data.path, name: baseName(data.path) };
  setDocExt(extOf(link.name)); render();
  nameInput.value = stripExt(link.name);
  fitName();
  store.set(KEYS.name, nameInput.value);
  setBaseline(lfText(text), data.mtime || null);
  markSaved();
}

async function saveMd(saveAs = false) {
  const text = withEol(editor.value);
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
.prose th,.prose td{border:1px solid #dde1e8;padding:7px 12px;text-align:left}.prose th{background:#eceff5}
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

// Switches between Markdown mode (editor + preview) and code mode (editor only) by file extension.
// Does not repaint: callers run render() afterwards.
function setDocExt(ext) {
  docExt = isKnownExt(ext) ? ext : 'md';
  codeLang = CODE_EXTS[docExt] || null;
  app.dataset.mode = codeLang ? 'code' : 'md';
  extEl.textContent = '.' + docExt;
  saveBtn.textContent = codeLang ? 'Save' : 'Save .md';
  editor.placeholder = codeLang ? '' : 'Write Markdown here…';
  editor.setAttribute('aria-label', codeLang ? 'Source code' : 'Markdown source');
  hintEl.innerHTML = codeLang
    ? 'Ctrl/Cmd: <b>S</b> save · <b>Shift+S</b> save as · Tab indents'
    : MD_HINT;
  hintEl.title = hintEl.textContent;
  typingAssist();
  store.set(KEYS.ext, docExt);
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
}

// One place that puts a document into the editor and links it to its file (when known).
function applyDocument(original, fileName, newLink, mtime = null) {
  link = newLink;
  baseline = newLink ? lfText(original) : null;   // before setDocExt: refreshView() may enter Compare
  baselineMtime = mtime;
  setDocExt(extOf(fileName));
  crlf = /\r\n/.test(original);
  dirty = false;
  editor.value = original.replace(/^\uFEFF/, '');
  histReset();
  nameInput.value = stripExt(fileName);
  fitName();
  editor.scrollTop = 0;
  render();
  scheduleSave();
  showLink();
  if (newLink) {
    closePanel();
    setStatus(`Linked to ${newLink.kind === 'server' ? fullPath(newLink.path) : newLink.name} — Save overwrites it`);
  }
  // Already in Compare: refreshView() sees no view change, so repaint against the new baseline here
  if (app.dataset.view === 'compare') scheduleDiff(0);
}

/* In-page folder browser (fallback when the OS has no file dialog we can call) */
async function browseFiles(onFile, dir = '') {
  try {
    const r = await api('/api/ls', { dir }, 8000);
    const bar = panel('Choose a file', [`Folder: ${r.dir || r.root}`], [['Close', closePanel]]);
    const list = document.createElement('div');
    list.className = 'filelist';
    const add = (label, fn) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); list.append(b);
    };
    if (r.parent !== null) add('↑  Up', () => browseFiles(onFile, r.parent));
    r.entries.forEach((en) => {
      const full = r.dir ? `${r.dir}/${en.name}` : en.name;
      if (en.type === 'dir') add(`${en.name}/`, () => browseFiles(onFile, full));
      else add(en.name, () => onFile(full));
    });
    if (!r.entries.length) { const p = document.createElement('p'); p.textContent = 'No folders or Markdown files here.'; list.append(p); }
    diagEl.insertBefore(list, bar);
  } catch (err) { setStatus(`Could not list folder: ${err.message}`, true); }
}

// Link the document already in the editor to a file chosen by the user (no content change)
async function linkExisting(p, original) {
  try {
    const r = await api('/api/read', { path: p }, 8000);
    if (lfText(r.content) !== lfText(original) &&
        !confirm(`${r.path} has different content than the file you opened.\nLink it anyway? Save will overwrite it.`)) return;
    link = { kind: 'server', path: r.path, name: r.name };
    baseline = lfText(r.content);
    baselineMtime = r.mtime || null;
    dirty = lfText(editor.value) !== baseline;
    closePanel();
    showLink();
    setStatus(`Linked to ${r.path} — Save overwrites it`);
  } catch (err) { setStatus(`Could not link: ${err.message}`, true); }
}

async function pickAndLink(original) {
  if (dialogOpen) return;
  dialogOpen = true;
  try {
    const r = await api('/api/pick', {});
    if (r.cancelled) { setStatus('Not linked — Save will ask where to put the file'); return; }
    await linkExisting(r.path, original);
  } catch (err) {
    if (err.data && err.data.nopicker) browseFiles((p) => linkExisting(p, original));
    else if (err.status !== 409) setStatus(`Could not open the file dialog: ${err.message}`, true);
  } finally { dialogOpen = false; }
}

// Permission step for a file outside the folder the server watches (e.g. an external drive).
// The server remembers the answer, so this is asked once per file.
function askAllow(p, then) {
  panel('Allow access to this file?',
    [`${fullPath(p)}\nis outside ${serverRoot || 'your home folder'}. Allow Markdown Editor to read it and save changes to it? You will not be asked again for this file.`],
    [
      ['Allow', async () => {
        try { await api('/api/allow', { path: p }, 8000); closePanel(); await then(); }
        catch (err) { setStatus(`Could not allow: ${err.message}`, true); }
      }, true],
      ['Cancel', closePanel],
    ]);
}

function askWhereItIs(name, original, why) {
  setStatus(why, true);
  panel(`Where is ${name}?`,
    ['Your browser does not say where a dropped file lives, and it was not found in your home folder or on a mounted drive. Choose it once (this also allows access on an external drive) and Save will overwrite it from then on.'],
    [
      ['Choose the file…', () => pickAndLink(original), true],
      ['Browse folders', () => browseFiles((p) => linkExisting(p, original))],
      ['Not now', closePanel],
    ]);
}

// Link a dropped file only through its EXACT full path. Never guess from the file name.
//   - Chrome/Edge: the browser hands over a file handle (handled elsewhere)
//   - Safari: the drop carries a file:// URL with the full path
//   - anything else: the user picks the file in the OS dialog ("Choose the file…"), which gives the exact path
const fileUrlToPath = (u) => {
  try {
    const url = new URL(u.trim());
    if (url.protocol !== 'file:') return null;
    let p = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch (e) { return null; }
};

async function bindViaServer(name, original, dropPath) {
  if (!dropPath) {
    link = null; showLink();
    askWhereItIs(name, original, `This browser does not reveal where ${name} is, so it was not linked`);
    return;
  }
  chipEl.className = 'link off';
  chipEl.textContent = 'Linking…';
  // The server accepts the path only if the file there has exactly the dropped content
  try {
    const r = await api('/api/resolve', { name, content: original, path: dropPath }, 9000);
    if (r.identical.length === 1) {
      link = { kind: 'server', path: r.identical[0], name: baseName(r.identical[0]) };
      baselineMtime = r.mtime || null;
      showLink();
      setStatus(`Linked to ${fullPath(r.identical[0])} — Save overwrites it`);
      return;
    }
  } catch (err) { /* handled below */ }
  link = null; showLink();
  setStatus(`${name}: the dropped path was not accepted — permission needed`, true);
  askAllow(dropPath, () => linkExisting(dropPath, original));
}

function loadFile(file, dropPath = null) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const original = String(reader.result);
    applyDocument(original, file.name, null);
    if (serverRoot) bindViaServer(file.name, original, dropPath);
    else {
      setStatus('Opened, but Save cannot overwrite this file yet. Click the "Not linked" chip to see why.', true);
      openDiag(false);
    }
  };
  reader.readAsText(file);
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

// Drag & drop a file anywhere on the page
let dragDepth = 0;
const hasFiles = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
window.addEventListener('dragenter', (ev) => { if (hasFiles(ev)) { dragDepth++; dropEl.classList.add('on'); } });
window.addEventListener('dragleave', (ev) => { if (hasFiles(ev) && --dragDepth <= 0) { dragDepth = 0; dropEl.classList.remove('on'); } });
window.addEventListener('dragover', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
window.addEventListener('drop', (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
  dragDepth = 0;
  dropEl.classList.remove('on');
  const file = ev.dataTransfer.files[0];
  // Safari exposes the dragged file's real location as a file:// URL; read it inside the event
  let dropPath = null;
  for (const t of ['public.file-url', 'text/uri-list', 'text/plain']) {
    let v = '';
    try { v = ev.dataTransfer.getData(t) || ''; } catch (e) { v = ''; }
    dropPath = fileUrlToPath(v.split(/\r?\n/).find((l) => l.startsWith('file:')) || '');
    if (dropPath) break;
  }
  loadFile(file, dropPath);
});
