// static/js/files.js

/* Save, export, open and drag & drop.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

const withEol = (text) => (crlf ? text.replace(/\n/g, '\r\n') : text);

function markSaved() {
  // With the helper, the flush wrote the mirror; anything typed since stays Unsaved (the
  // debounced doc/dirty check corrects the chip within a second).
  dirty = serverRoot ? false : (hugeMode ? false : lfText(ed.getValue()) !== baseline);
  showLink();
  setStatus('');
  scheduleDirtyCheck();
}

async function writeLinked() {
  // Capture the text the flush is about to write, before the request goes out: a keystroke
  // during the save is a new edit and must still show as a diff in Compare.
  const saved = captureSavedText();
  let data = null;
  try { data = await api('/api/doc/flush', { client: clientId(), path: link.path }); }
  catch (err) {
    if (err.data && err.data.outside) { askAllow(link.path, () => writeLinked()); return; }
    if (err.data && err.data.changed) {
      if (!(await askYesNo(
        'File changed on disk',
        `${fullPath(link.path)} was modified outside Sturdy Editor. Overwrite it with your version?`,
        'Overwrite'
      ))) {
        setStatus('Not saved: file changed on disk', true);
        return;
      }
      data = await api('/api/doc/flush', { client: clientId(), path: link.path, force: true });
    } else {
      throw err;
    }
  }
  // The file on disk now holds the mirror; hand Compare that text instead of making it re-read.
  installSavedBaseline(saved, data.mtime || null);
  markSaved();
}

async function saveAsServer() {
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
  // The saveas writes the mirror; capture it before the request (a keystroke during the save is
  // a new edit and must still show as a diff in Compare).
  const saved = captureSavedText();
  try {
    data = await api('/api/doc/saveas', { client: clientId(), path: wanted, overwrite });
  } catch (err) {
    if (err.status !== 409) throw err;
    if (!(await askYesNo('Overwrite file?', `${err.data.path} already exists. Overwrite it?`, 'Overwrite'))) return;
    data = await api('/api/doc/saveas', { client: clientId(), path: wanted, overwrite: true });
  }
  link = { kind: 'server', path: data.path, name: baseName(data.path) };
  saveCursorNow();   // remember the caret under the new path too
  setDocExt(extOf(link.name)); render();
  nameInput.value = stripExt(link.name);
  fitName();
  store.set(KEYS.name, nameInput.value);
  resetRenameState();
  // The session was re-keyed to the new path on the helper side; follow it here.
  if (docSession) docSession.path = data.path;
  installSavedBaseline(saved, data.mtime || null);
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
  if (!docReady) { setStatus('The document is still loading', true); return; }
  if (docReadonly && !saveAs) {
    setStatus('This file opens read-only — Save as… writes a new file instead.', true);
    return;
  }
  saving = true;
  try {
    try {
      if (link && !saveAs) {
        // the flush serializes the helper's mirror: every edit must be in it first
        await syncSessionForSave();
        return await writeLinked();
      }
      if (serverRoot) {
        await syncSessionForSave();
        return await saveAsServer();
      }
    } catch (err) {
      console.error('Save failed:', err);
      setStatus(`Could not save: ${err.message || err}`, true);
      return; // never fall back to a silent download after a real error
    }
    const text = withEol(ed.getValue());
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
:root{color-scheme:light;--text:#1c2433;--muted:#5c6779;--t-comment:#8590a3;--t-punct:#5c6779;--t-prop:#0c7c8c;--t-num:#a85f0a;--t-str:#2a7d46;--t-op:#2f6fd1;--t-kw:#2f5fc4;--t-fn:#0c7c8c;--t-var:#a85f0a;--t-meta:#9a5a08;--t-ins:#2a7d46;--t-del:#b4534b}
body{margin:0;background:#fafbfd;color:#1c2433}
.prose{max-width:68ch;margin:0 auto;padding:40px 24px 80px;font:16px/1.7 "New York",Charter,"Iowan Old Style","Palatino Linotype",Georgia,serif;overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;line-height:1.25;margin:1.6em 0 .5em}
.prose h1{font-size:28px;line-height:1.2;letter-spacing:-.02em;margin:0 0 .6em}.prose h2{font-size:19px;font-weight:650}.prose h3{font-size:1.15em}
.prose p,.prose ul,.prose ol,.prose blockquote,.prose table,.codeblock{margin:0 0 1.1em}
.prose ul,.prose ol{padding-left:1.5em}
.prose a{color:#2f6fd1}.prose img{max-width:100%}
.prose blockquote{padding:.1em 1.1em;color:#5c6779;border-left:3px solid #2f6fd1;background:#f1f5fc;border-radius:0 16px 16px 0}
.prose table{border-collapse:separate;border-spacing:0;display:block;overflow-x:auto;font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;border:1px solid rgba(25,45,85,.10);border-radius:16px}
.prose th,.prose td{border:0;border-bottom:1px solid rgba(25,45,85,.10);padding:8px 14px;text-align:left;overflow-wrap:break-word}.prose th{background:#dbe7fb;color:#15335f;font-weight:600;white-space:nowrap}.prose tr:last-child td{border-bottom:0}
.prose :not(pre)>code{font:.86em ui-monospace,"SF Mono",Menlo,Consolas,monospace;background:#edf2f9;padding:.14em .4em;border-radius:5px}
.codeblock{border:0;border-radius:16px;overflow:hidden;background:#f1f4f8;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif}
.codehead{padding:6px 14px;background:transparent;border-bottom:0;font:12px ui-monospace,"SF Mono",Menlo,Consolas,monospace;color:#5c6779}
.codeblock pre{margin:0;padding:6px 16px 14px;overflow-x:auto;font:13px/1.65 ui-monospace,"SF Mono",Menlo,Consolas,monospace;tab-size:2}
.codeblock pre code{font:inherit;background:none;padding:0}
.token.comment,.token.prolog,.token.doctype,.token.cdata{color:#8590a3;font-style:italic}
.token.punctuation{color:#5c6779}
.token.property,.token.tag,.token.constant,.token.symbol{color:#0c7c8c}
.token.boolean,.token.number{color:#a85f0a}
.token.selector,.token.attr-name,.token.string,.token.char,.token.builtin,.token.inserted{color:#2a7d46}
.token.operator,.token.entity,.token.url{color:#2f6fd1}
.token.atrule,.token.attr-value,.token.keyword{color:#2f5fc4}
.token.function,.token.class-name{color:#0c7c8c}
.token.regex,.token.important,.token.variable,.token.deleted{color:#a85f0a}
.token.macro,.token.attribute,.token.annotation,.token.lifetime-annotation,.token.label{color:#9a5a08}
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
  docReady = false;
  link = newLink;
  // The session mirror is already LF-normalized; with the helper, `meta.dirty` says whether the
  // journal resumed unflushed edits (baseline unknown until Compare reads the disk copy).
  // Re-running lfText on mirror text would scan and copy the whole document for nothing
  // (docsession::normalize_text already stripped the BOM and rewrote CRLF → LF).
  baseline = serverRoot
    ? (meta && meta.dirty ? null : original)
    : (newLink && !alreadyLoaded && original.length < BIG_LIMIT ? lfText(original) : null);
  baselineMtime = mtime;
  setDocExt(extOf(fileName));
  crlf = serverRoot ? !!(meta && meta.crlf) : (alreadyLoaded ? openedCrlf : /\r\n/.test(original));
  dirty = !!(meta && meta.dirty);
  // Fresh document: fresh undo history (the wrapper's loadDocument), language re-detected from the name.
  // For the big path, `original` is the text the chunked reader assembled. Drop any cached history
  // from the previous document so a reload cannot bring it back.
  ed.loadDocument(original.replace(/^\uFEFF/, ''), fileName, loadOptionsFor(meta, original));
  store.set(KEYS.state, '');
  setHugeMode(ed.view.state.doc.length >= BIG_LIMIT);
  docReady = true;
  setDocReadonly(!!(flags && flags.readonly), (flags && flags.reason) || '');
  nameInput.value = stripExt(fileName);
  fitName();
  resetRenameState();
  resetScroll();
  render();
  updateStats();
  scheduleSave();
  showLink();
  if (newLink && !docReadonly) closePanel();
  // Already in Compare: refreshView() sees no view change, so repaint against the new baseline here.
  // A large document has no baseline yet; read it now so the original side is the new file, not the
  // previous one.
  if (app.dataset.view === 'compare') {
    if (baseline === null) await ensureBaseline();
    refreshCompare();
  }
  await restoreCursorPosition();
}

/* ---------- Disk changes on tab/app resume ----------
   The helper compares the linked file on disk with the session baseline. A clean tab reloads
   from disk silently; a dirty tab asks the user with a blocking dialog. */

let diskDialogPromise = null;
function askDiskChanged(path) {
  if (diskDialogPromise) return diskDialogPromise;
  diskDialogPromise = new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'disk-modal';
    const box = document.createElement('div');
    box.className = 'disk-modal-box';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'diskModalTitle');

    const title = document.createElement('h2');
    title.id = 'diskModalTitle';
    title.textContent = 'File at disk Changed';
    const where = document.createElement('p');
    where.className = 'verdict';
    where.textContent = `${fullPath(path)} was changed on disk outside Sturdy Editor.`;
    const body = document.createElement('p');
    body.textContent = 'This tab has unsaved changes. Continue with your version (the next Save will overwrite the file on disk), or discard your changes and reload the file from disk.';

    const actions = document.createElement('div');
    actions.className = 'disk-modal-actions';
    const overwrite = document.createElement('button');
    overwrite.type = 'button';
    overwrite.className = 'btn-primary';
    overwrite.textContent = 'Continue with overwrite';
    const discard = document.createElement('button');
    discard.type = 'button';
    discard.textContent = 'Discard changes and reload';
    actions.append(overwrite, discard);
    box.append(title, where, body, actions);
    overlay.append(box);
    document.body.append(overlay);

    const finish = (choice) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      diskDialogPromise = null;
      resolve(choice);
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      if (ev.key === 'Tab') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        (document.activeElement === overwrite ? discard : overwrite).focus();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey || ev.altKey) && ev.key !== 'Enter') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      if (box.contains(ev.target)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    };
    overwrite.addEventListener('click', () => finish('overwrite'));
    discard.addEventListener('click', () => finish('discard'));
    document.addEventListener('keydown', onKey, true);
    overwrite.focus();
  });
  return diskDialogPromise;
}

async function applyDiskReload(meta) {
  if (!link || !meta) return;
  const wasBusy = sessionBusy;
  sessionBusy = true;
  try {
    adoptDocSession(meta);
    deltaPending = null;
    deltaBaseUnknown = false;
    const text = await readSessionTextWithRetry(meta, meta.bytes);
    await applyDocument(text, link.name, link, meta.mtime || null, true, !!meta.crlf, { ...meta, dirty: false }, meta);
    if (!meta.readonly) setStatus(`Reloaded ${link.name} from disk`);
  } finally {
    sessionBusy = wasBusy;
    if (!wasBusy) pumpDelta();
  }
}

// After /api/doc/open recovered an unsaved draft while the file on disk had changed, ask what
// to do. The Rust session already has the new disk file as its flushed baseline.
async function resolveDiskConflictAfterOpen(meta) {
  if (!link || !meta || !meta.diskChanged || !meta.dirty) return;
  const wasBusy = sessionBusy;
  sessionBusy = true;
  try {
    const choice = await askDiskChanged(link.path);
    if (choice === 'discard') {
      const rr = await api('/api/doc/reload', { client: clientId() }, 60000);
      await applyDiskReload(rr);
    } else {
      const rr = await api('/api/doc/accept-disk', { client: clientId() }, 60000);
      baselineMtime = rr.mtime || meta.mtime || null;
      if (rr.readonly !== undefined) setDocReadonly(!!rr.readonly, rr.reason || '');
      if (app.dataset.view === 'compare') {
        try {
          const disk = await readDisk();
          setBaseline(disk.text, disk.mtime);
        } catch (e) { /* keep the current baseline */ }
      }
      dirty = !!rr.dirty;
      showLink();
      if (rr.readonly) setStatus(rr.reason || 'This file opens read-only.', true);
      else setStatus('Kept your unsaved; next Save overwrite on disk');
    }
  } catch (err) {
    setStatus(`Could not resolve the disk change: ${err.message || err}`, true);
  } finally {
    sessionBusy = wasBusy;
    if (!wasBusy) pumpDelta();
  }
}

let diskCheckBusy = false;
let diskCheckQueued = false;
let diskCheckRetryTimer = 0;

function scheduleDiskCheckRetry(delay = 500) {
  clearTimeout(diskCheckRetryTimer);
  diskCheckRetryTimer = setTimeout(() => {
    diskCheckRetryTimer = 0;
    checkDiskForCurrentTab();
  }, delay);
}

async function checkDiskForCurrentTab() {
  if (!serverRoot || !docReady || !link || link.kind !== 'server' || !docSession) return false;
  if (diskCheckBusy) {
    diskCheckQueued = true;
    return false;
  }
  if (sessionBusy || saving || dialogOpen) {
    scheduleDiskCheckRetry();
    return false;
  }
  diskCheckBusy = true;
  let locked = false;
  try {
    await drainDelta();
    if (!docReady || !link || !docSession) return false;
    sessionBusy = true;
    locked = true;
    const r = await api('/api/doc/check', { client: clientId() }, 30000);
    if (!r.changed) {
      if (r.mtime) baselineMtime = r.mtime;
      return false;
    }
    if (r.dirty) {
      const choice = await askDiskChanged(link.path);
      if (choice === 'discard') {
        const rr = await api('/api/doc/reload', { client: clientId() }, 60000);
        await applyDiskReload(rr);
      } else {
        const rr = await api('/api/doc/accept-disk', { client: clientId() }, 60000);
        baselineMtime = rr.mtime || r.mtime || null;
        if (rr.readonly !== undefined) setDocReadonly(!!rr.readonly, rr.reason || '');
        if (app.dataset.view === 'compare') {
          try {
            const disk = await readDisk();
            setBaseline(disk.text, disk.mtime);
          } catch (e) { /* keep the current baseline */ }
        }
        dirty = !!rr.dirty;
        showLink();
        if (rr.readonly) setStatus(rr.reason || 'This file opens read-only.', true);
        else setStatus('Kept your unsaved; next Save overwrite on disk');
      }
    } else if (r.reloaded) {
      await applyDiskReload(r);
    } else if (r.clean) {
      baselineMtime = r.mtime || baselineMtime;
      if (app.dataset.view === 'compare') {
        try {
          const disk = await readDisk();
          setBaseline(disk.text, disk.mtime);
        } catch (e) { /* keep the current baseline */ }
      }
      dirty = false;
      showLink();
    }
    return true;
  } catch (err) {
    setStatus(`Could not check the file on disk: ${err.message || err}`, true);
    return false;
  } finally {
    if (locked) sessionBusy = false;
    diskCheckBusy = false;
    if (locked) pumpDelta();
    if (diskCheckQueued) {
      diskCheckQueued = false;
      if (!diskCheckBusy) checkDiskForCurrentTab();
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkDiskForCurrentTab();
});

let openToken = 0;

// Opens a file through this tab's document session: doc/open builds (or resumes) the mirror on
// the helper, then the text comes back in chunks through /api/doc/text. The previous document's
// session is kept until the new one exists, so a failed open never loses the old draft.
async function openDocument(path, opts = {}) {
  const token = ++openToken;
  clearTimeout(restoreRetryTimer);   // a pending boot-restore retry must not fight this open
  restoreToken++;
  app.dataset.busy = 'false';
  sessionBusy = true;
  // Flush the previous document's caret under its own path before the link changes below.
  saveCursorNow();
  const prevLink = link;
  const prevReady = docReady;
  const prevSession = docSession;
  const prevPath = prevSession ? prevSession.path : null;   // canonical form (what doc/open echoed)
  const pendingLink = { kind: 'server', path: fullPath(path), name: baseName(path) };
  // Commit the link before the first await: if the tab is suspended while the file is still
  // loading, the next boot restores this file instead of falling back to an old/blank tab.
  link = pendingLink;
  docReady = false;
  store.set(KEYS.state, '');
  persistLink();
  let meta;
  try {
    // Reopening a path resumes its journal (the draft is never silently discarded); the
    // same-file case is short-circuited in openHandedOver before this can run.
    meta = await requestDocOpenWithRetry(path, opts, 3, () => token !== openToken);
  } catch (err) {
    sessionBusy = false;
    if (token !== openToken) return;
    link = prevLink;
    docReady = prevReady;
    persistLink();
    showLink();
    throw err;
  }
  sessionBusy = false;
  if (token !== openToken) return;
  const newLink = { kind: 'server', path: meta.path, name: meta.name };
  link = newLink;
  persistLink();
  // Close the previous document's session/journal before installing the new one (including an
  // unlinked draft whose path was null).
  if (prevSession && (prevPath === null || fullPath(prevPath) !== fullPath(meta.path))) {
    closeDocSession(prevPath);
  }
  adoptDocSession(meta);
  deltaPending = null;                          // bursts of the previous document are void
  if (meta.bytes >= BIG_LIMIT) {
    // Establish the real file mode before any source is shown: .log opens as log, never as the
    // previous tab's Markdown mode while progressive loading is under way.
    setDocExt(extOf(meta.name));
    app.dataset.busy = 'true';
    ed.setReadOnly(true);
    applyView('edit', false);   // the old document (read-only) stays visible; Compare cannot be typed into meanwhile
    try {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const text = await readSessionTextWithRetry(meta, meta.bytes);   // chunked /api/doc/text
      if (token !== openToken) return;
      // One frame with the finished text ready, then a single loadDocument swap.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await applyDocument(text, meta.name, newLink, meta.mtime || null, true, meta.crlf, meta, meta);
    } finally {
      if (token === openToken) {
        app.dataset.busy = 'false';
        ed.setReadOnly(docReadonly);
      }
    }
  } else {
    const text = await readSessionTextWithRetry(meta, meta.bytes);
    if (token !== openToken) return;
    await applyDocument(text, meta.name, newLink, meta.mtime || null, true, meta.crlf, meta, meta);
  }
  if (token === openToken && meta.diskChanged && meta.dirty && link) {
    await resolveDiskConflictAfterOpen(meta);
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
