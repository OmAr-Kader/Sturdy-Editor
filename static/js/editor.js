/* Copy buttons, stats, autosave, editing helpers, keyboard.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Copy buttons ---------- */
function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  }
  return Promise.resolve(legacyCopy(text));
}
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) { /* ignore */ }
  ta.remove();
}
preview.addEventListener('click', (e) => {
  const btn = e.target.closest('.copy');
  if (!btn) return;
  const code = btn.closest('.codeblock').querySelector('code');
  copyText(code.textContent).then(() => {
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
  });
});

/* ---------- Stats & autosave ---------- */
let statsSeq = 0, statsCtl = null;
function paintStats(words, chars, lines) {
  statsEl.textContent = `${words.toLocaleString()} words · ${chars.toLocaleString()} chars · ${lines.toLocaleString()} lines`;
}
function localStats(text) {
  return {
    words: text.trim() ? text.trim().split(/\s+/).length : 0,
    chars: text.length,
    lines: text ? text.split('\n').length : 0,
  };
}
async function updateStats() {
  if (bigMode) {
    statsEl.textContent = `${bigTextLength.toLocaleString()} chars · ${bigLineStarts.length.toLocaleString()} lines · large-file mode`;
    return;
  }
  const text = editor.value;
  if (!serverRoot) {
    const s = localStats(text);
    paintStats(s.words, s.chars, s.lines);
    return;
  }
  const seq = ++statsSeq;
  if (statsCtl) statsCtl.abort();
  const ctl = statsCtl = new AbortController();
  try {
    const r = await api('/api/stats', { text }, 5000, ctl);
    if (seq === statsSeq) paintStats(r.words, r.chars, r.lines);
  } catch (err) {
    // A transient helper failure must never blank the status line; count locally for this tick.
    if (seq === statsSeq) {
      const s = localStats(text);
      paintStats(s.words, s.chars, s.lines);
    }
  } finally {
    if (statsCtl === ctl) statsCtl = null;
  }
}

let saveTimer = 0;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // localStorage synchronously copies strings into WebKit's storage process. Avoid that multi-MB
    // copy after every edit; linked large files remain recoverable from disk and keep dirty state.
    const docOk = bigMode ? store.set(KEYS.doc, '') : store.set(KEYS.doc, editor.value);
    const ok = docOk && store.set(KEYS.name, nameInput.value) && store.set(KEYS.docOf, linkId());
    histSave();
    cacheMsg = ok ? 'cached ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'cache unavailable';
    renderStatus();
  }, 400);
}

editor.addEventListener('input', () => {
  refreshBigIndex();
  paintEditor(); scheduleRender(); scheduleSave();
  if (app.dataset.view === 'compare') scheduleDiff();
  // Unsaved = differs from the file on disk (baseline); without a known disk copy any edit counts
  const d = bigMode ? true : (link && baseline !== null ? lfText(editor.value) !== baseline : true);
  if (d !== dirty) { dirty = d; showLink(); }
});
const fitName = () => { nameInput.style.width = Math.max(6, nameInput.value.length + 1) + 'ch'; };
// WebKit on macOS ignores the autocapitalize attribute (iOS-only), so do sentence-case by hand.
// Registered before the handler below so the corrected value is what gets saved/compared.
nameInput.addEventListener('input', (e) => {
  if (e.inputType !== 'insertText' || !/^\p{Ll}$/u.test(e.data || '')) return;
  const pos = nameInput.selectionStart;
  if (pos === null || pos !== nameInput.selectionEnd) return;
  const before = nameInput.value.slice(0, pos - 1);
  if (before === '' || /[.!?]\s+$/.test(before)) {
    nameInput.setRangeText(e.data.toLocaleUpperCase(), pos - 1, pos, 'end');
  }
});
nameInput.addEventListener('input', () => {
  fitName();
  updateTitle();
  scheduleSave();
  // only a real rename unlinks (browsers can fire a spurious input event when restoring a reloaded page)
  if (link && nameInput.value !== stripExt(link.name)) {
    link = null;
    showLink();
    setStatus('Renamed — the next Save asks where to put the file');
  }
});

/* ---------- Editing helpers ---------- */
// Uses execCommand so the browser's native undo stack keeps working.
function replaceRange(start, end, text, selStart, selEnd) {
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(start, end);
  let ok = false;
  try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
  if (!ok) {
    editor.setRangeText(text, start, end, 'end');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
  editor.setSelectionRange(selStart, selEnd);
}

function wrapSelection(before, after, placeholder) {
  const s = editor.selectionStart, e = editor.selectionEnd;
  const sel = editor.value.slice(s, e) || placeholder;
  const text = before + sel + after;
  replaceRange(s, e, text, s + before.length, s + before.length + sel.length);
}

function insertLink() {
  const s = editor.selectionStart, e = editor.selectionEnd;
  const sel = editor.value.slice(s, e) || 'link text';
  const text = `[${sel}](url)`;
  const urlStart = s + sel.length + 3;
  replaceRange(s, e, text, urlStart, urlStart + 3);
}

function insertFence(lang) {
  const value = editor.value;
  const s = editor.selectionStart, e = editor.selectionEnd;
  const sel = value.slice(s, e);
  const atLineStart = s === 0 || value[s - 1] === '\n';
  const lead = atLineStart ? '' : '\n';
  const tag = lang === 'plain' ? '' : lang;
  const open = `${lead}${FENCE}${tag}\n`;
  const close = `\n${FENCE}\n`;
  const text = open + sel + close;
  const caret = s + open.length;
  replaceRange(s, e, text, caret, caret + sel.length);
}

function lineBounds(value, s, e) {
  const start = value.lastIndexOf('\n', s - 1) + 1;
  let end = value.indexOf('\n', e);
  if (end === -1) end = value.length;
  // If selection ends right after a newline, don't include the next line
  if (e > s && value[e - 1] === '\n') end = e - 1;
  return [start, end];
}

function indentSelection(outdent) {
  const value = editor.value;
  const s = editor.selectionStart, e = editor.selectionEnd;
  const multi = value.slice(s, e).includes('\n');

  if (!outdent && !multi) {
    replaceRange(s, e, '  ', s + 2, s + 2);
    return;
  }
  const [start, end] = lineBounds(value, s, e);
  const lines = value.slice(start, end).split('\n');
  let firstDelta = 0, total = 0;
  const out = lines.map((line, i) => {
    if (!outdent) {
      if (i === 0) firstDelta = 2;
      total += 2;
      return '  ' + line;
    }
    const m = /^( {1,2}|\t)/.exec(line);
    const remove = m ? m[0].length : 0;
    if (i === 0) firstDelta = -remove;
    total -= remove;
    return line.slice(remove);
  });
  replaceRange(start, end, out.join('\n'),
    Math.max(start, s + firstDelta), e + total);
}

function insideFence(value, pos) {
  const before = value.slice(0, pos);
  const fences = before.match(/^ {0,3}(`{3,}|~{3,})/gm);
  return !!fences && fences.length % 2 === 1;
}

function continueList(ev) {
  if (editor.selectionStart !== editor.selectionEnd) return false;
  const value = editor.value;
  const pos = editor.selectionStart;
  if (insideFence(value, pos)) return false;

  const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
  let lineEnd = value.indexOf('\n', pos);
  if (lineEnd === -1) lineEnd = value.length;
  if (pos !== lineEnd) return false; // only when the caret is at the end of the line

  const line = value.slice(lineStart, lineEnd);
  const m = /^(\s*)([-*+]|\d+[.)])\s(\[[ xX]\]\s)?/.exec(line);
  if (!m) return false;

  ev.preventDefault();
  const [whole, indent, marker, task] = m;
  // Empty item: end the list
  if (line.length === whole.length) {
    replaceRange(lineStart, lineEnd, '', lineStart, lineStart);
    return true;
  }
  let next = marker;
  const num = /^(\d+)([.)])$/.exec(marker);
  if (num) next = (parseInt(num[1], 10) + 1) + num[2];
  const text = '\n' + indent + next + ' ' + (task ? '[ ] ' : '');
  replaceRange(pos, pos, text, pos + text.length, pos + text.length);
  return true;
}


editor.addEventListener('keydown', (ev) => {
  const mod = ev.ctrlKey || ev.metaKey;

  if (mod && !ev.altKey) {
    const k = ev.key.toLowerCase();
    if (k === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); return; }
    if (k === 'y' && !ev.metaKey) { ev.preventDefault(); redo(); return; }
  }

  if (mod && !ev.altKey && !codeLang) {
    const k = ev.key.toLowerCase();
    if (k === 'b') { ev.preventDefault(); wrapSelection('**', '**', 'bold'); return; }
    if (k === 'i') { ev.preventDefault(); wrapSelection('*', '*', 'italic'); return; }
    if (k === 'e') { ev.preventDefault(); wrapSelection('`', '`', 'code'); return; }
    if (k === 'k') { ev.preventDefault(); insertLink(); return; }
  }
  if (ev.key === 'Tab' && !mod && !ev.altKey && !ev.isComposing) {
    // A visible inline suggestion is accepted with Tab, so the key is only cancelled when it should indent
    if (!ev.shiftKey && likelySuggestion()) { armTabProbe(); return; }
    ev.preventDefault();
    indentSelection(ev.shiftKey);
    return;
  }
  if (ev.key === 'Enter' && !mod && !ev.shiftKey && !ev.altKey && !ev.isComposing && !codeLang) {
    continueList(ev);
  }
});

fenceSelect.addEventListener('change', () => {
  if (fenceSelect.value) insertFence(fenceSelect.value);
  fenceSelect.value = '';
});
