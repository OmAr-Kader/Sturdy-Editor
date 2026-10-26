/* Large documents use CodeMirror 6 exclusively. The native textarea/highlight stack remains
   untouched for smaller files, preserving WebKit spelling and inline completion there. */
'use strict';

const MAX_NATIVE_FILE_SIZE = 500 * 1024;
const BIG_CHUNK = 128 * 1024;

let bigMode = false;
let bigEditor = null;
let bigPreview = null;
let bigCompare = null;
let bigLoading = false;
let bigChangeTimer = 0;
let bigCrlf = false;

function requireCodeMirror() {
  if (!window.CodeMirror6 || typeof window.CodeMirror6.create !== 'function') {
    throw new Error('CodeMirror 6 did not load');
  }
}

function bigValue() { return bigEditor ? bigEditor.getValue() : editor.value; }
function bigLength() { return bigEditor ? bigEditor.getLength() : editor.value.length; }
function bigLines() { return bigEditor ? bigEditor.getLineCount() : (editor.value ? editor.value.split('\n').length : 0); }
function documentValue() { return bigMode ? bigValue() : editor.value; }
function documentFocus() { if (bigMode && bigEditor) bigEditor.focus(); else editor.focus(); }

function onBigChange(changes) {
  if (bigLoading) return;
  dirty = true;
  showLink();
  updateStats();
  clearTimeout(bigChangeTimer);
  bigChangeTimer = setTimeout(() => {
    cacheMsg = 'large draft not cached';
    renderStatus();
  }, 250);
  if (app.dataset.view === 'compare') scheduleDiff();
  if (bigPreview && Array.isArray(changes) && changes.length) bigPreview.applyChanges(changes);
  else scheduleBigPreview();
}

function createBigEditor(value = '') {
  requireCodeMirror();
  if (bigEditor) bigEditor.destroy();
  bigLoading = true;
  bigEditor = window.CodeMirror6.create({
    parent: largeEditorEl,
    value,
    readOnly: false,
    lineWrapping: false,
    onChange: onBigChange,
  });
  bigLoading = false;
  attachBigScrollSync();
}

function setBigMode(on, value = null) {
  on = !!on;
  if (on === bigMode && (!on || bigEditor)) {
    if (on && value !== null) {
      bigLoading = true;
      bigEditor.setValue(value);
      bigLoading = false;
    }
    return;
  }
  bigMode = on;
  app.toggleAttribute('data-large', on);
  if (on) {
    createBigEditor(value === null ? editor.value : value);
    editor.value = '';
  } else {
    const value = bigEditor ? bigEditor.getValue() : '';
    if (bigEditor) bigEditor.destroy();
    bigEditor = null;
    largeEditorEl.replaceChildren();
    destroyBigPreview();
    destroyBigCompare();
    if (value) editor.value = value;
  }
  refreshView();
}

function scheduleBigPreview() {
  clearTimeout(scheduleBigPreview.timer);
  if (!bigMode || !bigEditor || !['split', 'preview'].includes(app.dataset.view)) return;
  scheduleBigPreview.timer = setTimeout(() => showBigPreview(bigValue()), 120);
}

function showBigPreview(text) {
  requireCodeMirror();
  if (!bigPreview) {
    bigPreview = window.CodeMirror6.create({
      parent: largePreviewEl,
      value: text,
      readOnly: true,
      lineWrapping: false,
    });
  } else bigPreview.setValue(text);
  attachBigScrollSync();
}

function destroyBigPreview() {
  if (bigPreview) bigPreview.destroy();
  bigPreview = null;
  largePreviewEl.replaceChildren();
}

function lockLargeEdit(message) {
  bigLoading = true;
  if (bigEditor) bigEditor.setReadOnly(true);
  app.dataset.busy = 'true';
  app.setAttribute('aria-busy', 'true');
  setStatus(message);
}

function unlockLargeEdit() {
  if (bigEditor) bigEditor.setReadOnly(false);
  bigLoading = false;
  delete app.dataset.busy;
  app.removeAttribute('aria-busy');
}

async function readDocumentIncrementally(path, meta) {
  setBigMode(true, '');
  lockLargeEdit(`Opening ${meta.name} — 0%`);
  let offset = 0, pendingCr = '';
  bigCrlf = false;
  try {
    while (offset < meta.bytes) {
      const r = await api('/api/readrange', { path, offset, length: BIG_CHUNK }, 15000);
      if (r.offset !== offset || r.next <= offset) throw new Error('The helper returned an invalid file chunk');
      let chunk = r.content || '';
      if (offset === 0) chunk = chunk.replace(/^\uFEFF/, '');
      chunk = pendingCr + chunk;
      pendingCr = !r.done && chunk.endsWith('\r') ? '\r' : '';
      if (pendingCr) chunk = chunk.slice(0, -1);
      bigCrlf ||= chunk.includes('\r\n');
      bigEditor.append(chunk.replace(/\r\n/g, '\n'));
      offset = r.next;
      setStatus(`Opening ${meta.name} — ${Math.min(100, Math.round(offset * 100 / meta.bytes))}%`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (r.done) break;
    }
    return { crlf: bigCrlf };
  } finally { unlockLargeEdit(); }
}

function showBigCompare(text) {
  requireCodeMirror();
  destroyBigCompare();
  bigCompare = window.CodeMirror6.create({
    parent: largeCompareEl,
    value: text,
    readOnly: true,
    lineWrapping: false,
  });
  attachBigScrollSync();
}

function destroyBigCompare() {
  if (bigCompare) bigCompare.destroy();
  bigCompare = null;
  largeCompareEl.replaceChildren();
}

function syncBigCompare(fromEditor) {
  if (!bigEditor || !bigCompare) return;
  const from = (fromEditor ? bigEditor : bigCompare).getScrollElement();
  const to = (fromEditor ? bigCompare : bigEditor).getScrollElement();
  const max = from.scrollHeight - from.clientHeight;
  to.scrollTop = (max > 0 ? from.scrollTop / max : 0) * (to.scrollHeight - to.clientHeight);
}

function syncBigPreview(fromEditor) {
  if (!bigEditor || !bigPreview) return;
  const from = (fromEditor ? bigEditor : bigPreview).getScrollElement();
  const to = (fromEditor ? bigPreview : bigEditor).getScrollElement();
  const max = from.scrollHeight - from.clientHeight;
  to.scrollTop = (max > 0 ? from.scrollTop / max : 0) * (to.scrollHeight - to.clientHeight);
}

function attachBigScrollSync() {
  if (!bigEditor) return;
  bigEditor.getScrollElement().onscroll = () => {
    if (app.dataset.view === 'compare') syncBigCompare(true);
    else if (app.dataset.view === 'split') syncBigPreview(true);
  };
  if (bigCompare) bigCompare.getScrollElement().onscroll = () => {
    if (app.dataset.view === 'compare') syncBigCompare(false);
  };
  if (bigPreview) bigPreview.getScrollElement().onscroll = () => {
    if (app.dataset.view === 'split') syncBigPreview(false);
  };
}

function revealLargeSelection() { if (bigEditor) bigEditor.focus(); }
window.mdEditorRevealFind = revealLargeSelection;
window.mdEditorFind = (query, backwards) => bigMode && bigEditor
  ? bigEditor.find(query, !!backwards)
  : window.find(query, false, !!backwards, true, false, true, false);
