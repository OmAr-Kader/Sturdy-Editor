/* Undo / redo that survives tab suspension.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Undo / redo (survives tab switches) ----------
   The page is destroyed when the app suspends a background tab, and the browser's own undo stack dies
   with it. So history is kept here: every edit is stored as a small splice (position, removed text,
   added text), merged while typing, and saved to this tab's localStorage with the draft. It is
   restored on boot only if it still matches the draft exactly. No Rust or Swift code is involved. */
const HIST_KEY = tk('mdEditor.hist');
const HIST_MAX_ENTRIES = 1500, HIST_MAX_CHARS = 400000, HIST_MAX_JSON = 700000, HIST_GROUP_MS = 800;
let undoStack = [], redoStack = [], histPrev = '', histChars = 0, histLastAt = 0, histApplying = false;

const hashText = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ':' + s.length;
};
const entryChars = (e) => e.r.length + e.a.length;
const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;

function histReset() {
  undoStack = []; redoStack = []; histChars = 0; histLastAt = 0; histPrev = bigMode ? '' : editor.value;
  store.set(HIST_KEY, '');
}

function histMerge(last, e) {
  if (last.r === '' && e.r === '' && e.p === last.p + last.a.length && !e.a.includes('\n') && !last.a.includes('\n')) {
    last.a += e.a; return true;                                   // typing run
  }
  if (last.a === '' && e.a === '' && e.p + e.r.length === last.p) {
    last.p = e.p; last.r = e.r + last.r; return true;              // Backspace run
  }
  if (last.a === '' && e.a === '' && e.p === last.p) {
    last.r += e.r; return true;                                    // forward-Delete run
  }
  return false;
}

function histRecord() {
  if (bigMode) { histPrev = ''; return; }
  const cur = editor.value, prev = histPrev;
  if (cur === prev) return;
  const max = Math.min(prev.length, cur.length);
  let p = 0;
  while (p < max && prev.charCodeAt(p) === cur.charCodeAt(p)) p++;
  if (p > 0 && isHigh(prev.charCodeAt(p - 1))) p--;               // never split a surrogate pair
  let s = 0;
  while (s < max - p && prev.charCodeAt(prev.length - 1 - s) === cur.charCodeAt(cur.length - 1 - s)) s++;
  if (s > 0 && isLow(cur.charCodeAt(cur.length - s))) s--;
  const e = { p, r: prev.slice(p, prev.length - s), a: cur.slice(p, cur.length - s) };
  histPrev = cur;
  redoStack = [];
  const now = Date.now(), last = undoStack[undoStack.length - 1];
  if (!(last && now - histLastAt < HIST_GROUP_MS && histMerge(last, e))) undoStack.push(e);
  histChars += entryChars(e);
  histLastAt = now;
  while (undoStack.length > HIST_MAX_ENTRIES || (histChars > HIST_MAX_CHARS && undoStack.length)) {
    histChars -= entryChars(undoStack.shift());
  }
}

// Keeps the caret visible after undo/redo (a textarea does not scroll to a programmatic selection).
function scrollCaretIntoView() {
  const cs = getComputedStyle(editor);
  const mirror = document.createElement('div');
  mirror.style.cssText = `position:absolute;visibility:hidden;top:0;left:-9999px;box-sizing:border-box;width:${editor.clientWidth}px;` +
    `font:${cs.font};letter-spacing:${cs.letterSpacing};tab-size:${cs.tabSize};white-space:${cs.whiteSpace};overflow-wrap:${cs.overflowWrap};` +
    `padding:${cs.paddingTop} ${cs.paddingRight} 0 ${cs.paddingLeft}`;
  mirror.textContent = editor.value.slice(0, editor.selectionEnd);
  const mark = document.createElement('span'); mark.textContent = '\u200b';
  mirror.append(mark);
  document.body.append(mirror);
  const top = mark.offsetTop, h = parseFloat(cs.lineHeight) || 24;
  mirror.remove();
  const view = scroller.clientHeight;
  if (top < scroller.scrollTop + h) scroller.scrollTop = Math.max(0, top - view / 3);
  else if (top + h * 2 > scroller.scrollTop + view) scroller.scrollTop = top - view * 2 / 3;
}

function histStep(undo) {
  const from = undo ? undoStack : redoStack, to = undo ? redoStack : undoStack;
  const e = from[from.length - 1];
  if (!e) return false;
  const [del, ins] = undo ? [e.a, e.r] : [e.r, e.a];
  if (editor.value.substr(e.p, del.length) !== del) { histReset(); return false; }   // out of sync: never apply a wrong edit
  from.pop(); to.push(e);
  editor.focus({ preventScroll: true });
  editor.setRangeText(ins, e.p, e.p + del.length, 'end');
  histPrev = editor.value; histLastAt = 0;
  histApplying = true;
  try { editor.dispatchEvent(new Event('input', { bubbles: true })); } finally { histApplying = false; }
  scrollCaretIntoView();
  return true;
}
const undo = () => histStep(true);
const redo = () => histStep(false);

function histSave() {
  if (bigMode) { store.set(HIST_KEY, ''); return; }
  let u = undoStack, s = '';
  for (let i = 0; i < 6; i++) {
    s = JSON.stringify({ v: 1, h: hashText(editor.value), u, r: redoStack });
    if (s.length <= HIST_MAX_JSON || !u.length) break;
    u = u.slice(Math.ceil(u.length / 2));                         // too big: keep the newest half
  }
  store.set(HIST_KEY, s.length <= HIST_MAX_JSON * 2 ? s : '');
}

function histLoad() {
  const raw = store.get(HIST_KEY);      // read before histReset() clears the stored copy
  histReset();
  try {
    const o = JSON.parse(raw || 'null');
    if (!o || o.v !== 1 || o.h !== hashText(editor.value) || !Array.isArray(o.u) || !Array.isArray(o.r)) return;
    const ok = (e) => e && Number.isInteger(e.p) && typeof e.r === 'string' && typeof e.a === 'string';
    if (!o.u.every(ok) || !o.r.every(ok)) return;
    undoStack = o.u; redoStack = o.r;
    histChars = undoStack.concat(redoStack).reduce((n, e) => n + entryChars(e), 0);
  } catch (e) { undoStack = []; redoStack = []; histChars = 0; }
}

editor.addEventListener('input', (ev) => { if (!histApplying && !ev.isComposing) histRecord(); });
editor.addEventListener('compositionend', histRecord);
// Edit > Undo / Redo from the macOS menu arrive as beforeinput events
editor.addEventListener('beforeinput', (ev) => {
  if (ev.inputType === 'historyUndo') { ev.preventDefault(); undo(); }
  else if (ev.inputType === 'historyRedo') { ev.preventDefault(); redo(); }
});
