/* Editor colour layer (#hl): the same glyphs as the textarea, in token colours.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   All colouring is done by the Rust helper (src/highlight.rs, syntaxmate). This file only keeps the layer
   in step with the text:

   - The layer is one <span> per source line, each ending with "\n", so its text is always `text + "\n"`.
   - On every edit the layer is patched at once, locally: a change inside one line keeps the colours already
     there (typed characters take the colour of the neighbouring token); anything else shows the new lines
     plain. Typing never waits for Rust.
   - Then only the changed lines go to the helper (/api/hl/sync). It answers with the lines it had to colour
     again (the edited ones, plus any later lines whose colour really changed, e.g. after opening a comment)
     and they replace those lines in the layer. One request at a time; edits made meanwhile are merged into
     the next one.
   - If the helper and the page ever disagree (line count / length check, evicted session, error), the next
     request carries the whole text and starts over. */
'use strict';

const HL_MAX_CHARS = 3000000;   // above this the layer stays plain (the helper refuses more than 4 MB)
const HL_DOC = TAB || 'page';

let layerText = null;       // the text the layer spells (null = unknown: rebuild it)
let layerLines = 0;         // number of <span> lines in the layer
let hlSent = null;          // the text the helper holds after the last request we sent (null = nothing: send it all)
let hlSending = null;       // text of the request in flight
let hlAgain = false;        // edits arrived while a request was in flight
let hlOff = false;          // colouring is not available for this document: the layer stays plain
let hlFails = 0;
// Lines of the layer that were changed on this side and whose colours are therefore not trusted until the helper has
// answered for them (one conservative range [debtLo, debtHi) in current line numbers; debtLo < 0 = none). Without it a
// line edited and then edited back before the answer arrives would stay plain: the helper's text never differed.
let debtLo = -1, debtHi = -1;
let hlEpoch = 0;
const HL_DEBUG = false;   // shows a one-time diagnostic panel after start; set to false once colouring works
const HL_BUILD = 6;
const hlStat = { sent: 0, ok: 0, resync: 0, err: 0, applied: 0, last: '' };
const hlBlockStat = { asked: 0, coloured: 0, plain: 0, failed: 0, cached: 0 };   // preview code blocks (preview.js)            // bumped when the document or its type changes: answers of older requests are ignored

// Colouring gave up for this document: say so (status line + console) instead of silently showing plain text.
function hlGiveUp(why) {
  hlOff = true;
  try { console.error('Syntax colouring is off:', why); setStatus('Syntax colouring is off: ' + why, true); } catch (e) { /* no status line yet */ }
  hlShowProblem('Syntax colouring is off', why);
}

// A visible panel (not just the status line), so a failure cannot go unnoticed.
let hlProblemShown = false;
function hlShowProblem(title, detail) {
  if (hlProblemShown) return;
  hlProblemShown = true;
  try { panel(title, [detail], [['OK', closePanel, true]]); } catch (e) { /* page not ready */ }
}

// One check shortly after start: does the helper answer /api/hl/blocks, and does the answer contain colours?
async function hlSelfTest() {
  const text = 'fn main() { let a = 1; } // x';
  try {
    const r = await api('/api/hl/blocks', { items: [{ mode: 'code', lang: 'rust', text }] }, 15000);
    const one = r && r.results && r.results[0];
    if (!one || !one.ok || !String(one.lines && one.lines[0]).includes('class="token ')) {
      hlShowProblem('Colouring check failed', 'The helper answered, but without colours:\n' + JSON.stringify(r).slice(0, 400));
    }
  } catch (err) {
    hlShowProblem('Colouring check failed', 'POST /api/hl/blocks -> ' + (err.status ? 'HTTP ' + err.status + ' ' : '') + (err.message || err) + (err.data ? '\n' + JSON.stringify(err.data).slice(0, 300) : ''));
  }
}
setTimeout(hlSelfTest, 1500);

async function hlDiagnostic() {
  const lines = ['highlight.js build ' + HL_BUILD + ' is running.'];
  const t0 = performance.now();
  try {
    const r = await api('/api/hl/blocks', { items: [{ mode: 'code', lang: 'rust', text: 'fn main() { let a = 1; } // x' }] }, 15000);
    const one = r && r.results && r.results[0];
    lines.push('helper check: ' + (one && one.ok ? 'OK' : 'NOT OK') + ' in ' + Math.round(performance.now() - t0) + ' ms');
    lines.push('sample: ' + String(one && one.lines && one.lines[0]).slice(0, 110));
  } catch (err) {
    lines.push('helper check FAILED: ' + (err.status ? 'HTTP ' + err.status + ' ' : '') + (err.message || err) + (err.data ? ' ' + JSON.stringify(err.data).slice(0, 200) : ''));
  }
  const spans = hl.querySelectorAll('.token,[class^="md-"]').length;
  lines.push('editor layer: ' + hl.children.length + ' lines, ' + spans + ' coloured pieces, mode ' + (codeLang ? 'code .' + docExt : 'markdown') + ', off=' + hlOff);
  try {
    const piece = hl.querySelector('.token,[class^="md-"]');
    const cs = getComputedStyle(hl), wrap = hl.closest('.editor-wrap');
    lines.push('display: layer visibility=' + cs.visibility + ', display=' + cs.display + ', opacity=' + cs.opacity + ', size=' + Math.round(hl.getBoundingClientRect().width) + 'x' + Math.round(hl.getBoundingClientRect().height) + ', wrap classes="' + (wrap ? wrap.className : 'none') + '"');
    lines.push('first coloured piece: ' + (piece ? '<' + piece.tagName.toLowerCase() + ' class="' + piece.className + '"> computed colour ' + getComputedStyle(piece).color : 'none') + '; layer colour ' + cs.color);
    const root = getComputedStyle(document.documentElement);
    lines.push('palette: --t-kw=' + root.getPropertyValue('--t-kw').trim() + ' --t-fn=' + root.getPropertyValue('--t-fn').trim() + ' --text=' + root.getPropertyValue('--text').trim() + '; editor colour ' + getComputedStyle(editor).color);
  } catch (e) { lines.push('display check failed: ' + e); }
  try {
    // how many colour pieces really look coloured (computed colour differs from the plain text colour)?
    const base = getComputedStyle(hl).color;
    const count = (root) => { const all = root.querySelectorAll('.token'); let diff = 0; Array.from(all).slice(0, 300).forEach((n) => { if (getComputedStyle(n).color !== getComputedStyle(n.parentElement).color || n.className.indexOf('punctuation') >= 0) diff++; }); return all.length + ' tokens (' + diff + ' of the first ' + Math.min(all.length, 300) + ' look different from their surroundings)'; };
    lines.push('editor code tokens: ' + count(hl) + '; markdown pieces: ' + hl.querySelectorAll('[class^="md-"]').length);
    const pre = document.querySelector('#preview');
    lines.push('preview: ' + (pre ? pre.querySelectorAll('pre > code').length + ' code blocks, ' + count(pre) : 'none') + '; block requests ' + JSON.stringify(hlBlockStat));
    void base;
  } catch (e) { lines.push('token check failed: ' + e); }
  try {
    // what CSS does the RUNNING page have for code tokens?
    const sheets = Array.from(document.styleSheets);
    let total = 0, tokenRules = 0, unreadable = 0;
    const rulesOf = (s) => { try { return Array.from(s.cssRules); } catch (e) { unreadable++; return []; } };
    sheets.forEach((s) => rulesOf(s).forEach((r) => { total++; if (r.selectorText && r.selectorText.indexOf('.token.') >= 0) tokenRules++; }));
    lines.push('stylesheets: ' + sheets.length + ' (' + sheets.map((s) => (s.href || 'inline').split('/').pop()).join(', ') + '), rules ' + total + ', rules naming .token.x: ' + tokenRules + (unreadable ? ', unreadable ' + unreadable : ''));
    const kw = hl.querySelector('.token.keyword') || hl.querySelector('.token');
    if (kw) {
      const hit = [];
      sheets.forEach((s) => rulesOf(s).forEach((r) => { if (r.selectorText && r.style && r.style.color && kw.matches(r.selectorText)) hit.push(r.selectorText + ' => ' + r.style.color); }));
      lines.push('first token <' + kw.tagName.toLowerCase() + ' class="' + kw.className + '"> text "' + kw.textContent.slice(0, 12) + '", colour ' + getComputedStyle(kw).color + ', inline style "' + (kw.getAttribute('style') || '') + '"');
      lines.push('rules that set a colour on it: ' + (hit.length ? hit.join(' | ') : 'NONE'));
    }
  } catch (e) { lines.push('stylesheet check failed: ' + e); }
  lines.push('sync requests: sent ' + hlStat.sent + ', answered ' + hlStat.ok + ', applied ' + hlStat.applied + ', resync ' + hlStat.resync + ', errors ' + hlStat.err);
  if (hlStat.last) lines.push('last problem: ' + hlStat.last);
  if (window.__hlErrors && window.__hlErrors.length) lines.push('page errors: ' + window.__hlErrors.slice(0, 3).join(' || '));
  try { panel('Colouring diagnostic (send me this)', lines, [['OK', closePanel, true]]); } catch (e) { /* page not ready */ }
}
if (HL_DEBUG) {
  window.__hlErrors = [];
  window.addEventListener('error', (ev) => window.__hlErrors.push(String(ev.message) + ' @' + String(ev.filename || '').split('/').pop() + ':' + ev.lineno));
  window.addEventListener('unhandledrejection', (ev) => window.__hlErrors.push('promise: ' + String(ev.reason && ev.reason.message || ev.reason)));
  setTimeout(hlDiagnostic, 3000);
}

// The document (or its file type) changed: start the helper's session over and rebuild the layer.
function hlReset() {
  hlEpoch++;
  hlWatchShown = false;
  setTimeout(hlWatch, 0);
  layerText = null;
  hlSent = null;
  hlSending = null;
  hlAgain = false;
  hlOff = false;
  hlFails = 0;
  debtLo = debtHi = -1;
}

// a local edit replaced d.removed lines at d.from with d.lines.length lines
function debtAdd(d) {
  const k = d.lines.length, shift = k - d.removed, end = d.from + d.removed;
  let lo = d.from, hi = d.from + k;
  if (debtLo >= 0) {
    const mlo = debtLo < d.from ? debtLo : (debtLo >= end ? debtLo + shift : d.from);
    const mhi = debtHi <= d.from ? debtHi : (debtHi >= end ? debtHi + shift : d.from + k);
    lo = Math.min(lo, mlo); hi = Math.max(hi, mhi);
  }
  debtLo = lo; debtHi = hi;
}
// the helper's colours were applied to layer lines [a, b)
function debtCover(a, b) {
  if (debtLo < 0) return;
  if (a <= debtLo && b >= debtHi) debtLo = debtHi = -1;
  else if (a <= debtLo && b > debtLo) debtLo = b;
  else if (a < debtHi && b >= debtHi) debtHi = a;
}

const lineHtml = (l) => '<span>' + escapeHtml(l) + '\n</span>';

function paintPlain(text) {
  hl.innerHTML = text.split('\n').map(lineHtml).join('');
  layerText = text;
  layerLines = hl.children.length;
  debtLo = debtHi = -1;   // the whole text goes to the helper next
}

/* ---------- what changed between two texts, in whole lines ---------- */
// -> null when equal, else { from, removed, old, lines } : lines [from, from+removed) of `a` became `lines` in `b`.
function lineDelta(a, b) {
  if (a === b) return null;
  const la = a.length, lb = b.length, lim = Math.min(la, lb), B = 2048;
  let p = 0;
  while (p + B <= lim && a.startsWith(b.slice(p, p + B), p)) p += B;     // native compare in blocks, then by character
  while (p < lim && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  const maxS = lim - p;
  while (s + B <= maxS && a.endsWith(b.slice(lb - s - B, lb - s), la - s)) s += B;
  while (s < maxS && a.charCodeAt(la - 1 - s) === b.charCodeAt(lb - 1 - s)) s++;
  const ls = p === 0 ? 0 : a.lastIndexOf('\n', p - 1) + 1;               // start of the first changed line (same in a and b)
  let ea = a.indexOf('\n', la - s); if (ea === -1) ea = la;               // end of the last changed line
  let eb = b.indexOf('\n', lb - s); if (eb === -1) eb = lb;
  let from = 0, i = -1;
  while ((i = a.indexOf('\n', i + 1)) !== -1 && i < ls) from++;
  let removed = 1; i = ls - 1;
  while ((i = a.indexOf('\n', i + 1)) !== -1 && i < ea) removed++;
  return { from, removed, old: a.slice(ls, ea), lines: b.slice(ls, eb).split('\n') };
}

/* ---------- patching the layer ---------- */
// Replaces layer lines [from, from+count) with the given <span> html (already one span per line).
function replaceLines(from, count, html) {
  const kids = hl.children;
  if (count > 0) {
    const r = document.createRange();
    r.setStartBefore(kids[from]);
    r.setEndAfter(kids[from + count - 1]);
    r.deleteContents();
  }
  if (!html) return;
  const at = kids[from] || null;
  if (at) at.insertAdjacentHTML('beforebegin', html); else hl.insertAdjacentHTML('beforeend', html);
}

// One line edited inside itself: change the characters in place so the colours around them stay.
function patchInPlace(el, oldLine, newLine) {
  if (!el || el.textContent !== oldLine + '\n') return false;
  const lim = Math.min(oldLine.length, newLine.length);
  let p = 0; while (p < lim && oldLine.charCodeAt(p) === newLine.charCodeAt(p)) p++;
  let s = 0; while (s < lim - p && oldLine.charCodeAt(oldLine.length - 1 - s) === newLine.charCodeAt(newLine.length - 1 - s)) s++;
  const del = oldLine.length - p - s, ins = newLine.slice(p, newLine.length - s);
  // text node holding offset `at`; at a boundary the node that ENDS there wins, so new text takes the colour before it
  const where = (at) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let pos = 0, n;
    while ((n = w.nextNode())) {
      if (pos + n.data.length >= at) return [n, at - pos];
      pos += n.data.length;
    }
    return null;
  };
  if (del > 0) {
    const a = where(p), b = where(p + del);
    if (!a || !b) return false;
    const r = document.createRange();
    r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]);
    r.deleteContents();
  }
  if (ins) {
    const a = where(p);
    if (!a) return false;
    a[0].insertData(a[1], ins);
  }
  return el.textContent === newLine + '\n';
}

function applyLocal(d) {
  debtAdd(d);
  const el = hl.children[d.from];
  if (d.removed === 1 && d.lines.length === 1 && patchInPlace(el, d.old, d.lines[0])) return;
  replaceLines(d.from, d.removed, d.lines.map(lineHtml).join(''));
  layerLines += d.lines.length - d.removed;
}

// Brings the layer to the editor's text at once. Called on every edit and by render().
function paintEditor() {
  if (bigMode) { paintBigEditor(); return; }
  const text = editor.value;
  if (layerText === null || hl.children.length !== layerLines) {
    paintPlain(text);
    hlSent = null;
  } else if (text !== layerText) {
    applyLocal(lineDelta(layerText, text));
    layerText = text;
  }
  hlSchedule();
}

// Safety net: the layer must spell exactly the editor's text. Run by render().
function verifyEditorPaint() {
  if (bigMode) return;
  const text = editor.value;
  if (text.length > 300000 || hl.textContent === text + '\n') return;
  paintPlain(text);
  hlSent = null;
  hlSchedule();
}

/* ---------- talking to the helper ---------- */
function hlSchedule() {
  if (bigMode || hlOff || layerText === null) return;
  if (layerText.length > HL_MAX_CHARS) { hlGiveUp('this file has ' + layerText.length.toLocaleString('en-US') + ' characters; colouring is limited to ' + HL_MAX_CHARS.toLocaleString('en-US')); return; }
  if (hlSending !== null) { hlAgain = true; return; }
  hlSend();
}

async function hlSend() {
  try { await hlSendInner(); } catch (err) { hlStat.err++; hlStat.last = 'JS error: ' + (err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : err); hlSending = null; hlSent = null; }
}

async function hlSendInner() {
  const text = layerText;
  const epoch = hlEpoch;
  const body = { doc: HL_DOC, mode: codeLang ? 'code' : 'md', lang: codeLang ? docExt : null, n: layerLines, len: text.length };
  if (hlSent === null) {
    Object.assign(body, { from: 0, removed: 1, lines: text.split('\n'), full: true });
  } else {
    const d = lineDelta(hlSent, text);
    if (d) {
      Object.assign(body, { from: d.from, removed: d.removed, lines: d.lines });
    } else if (debtLo >= 0 && Math.min(debtHi, layerLines) > debtLo) {
      // same text on both sides, but some lines still wear unconfirmed colours: have the helper colour them again
      const lo = debtLo, hi = Math.min(debtHi, layerLines);
      Object.assign(body, { from: lo, removed: hi - lo, lines: text.split('\n').slice(lo, hi) });
    } else {
      debtLo = debtHi = -1;
      return;                                        // the helper already holds exactly this text
    }
  }
  hlSending = text;
  hlSent = text;                                     // the helper holds this once the request is handled
  let ans = null;
  hlStat.sent++;
  try {
    ans = await api('/api/hl/sync', body, 20000);
  } catch (err) {
    hlStat.err++; hlStat.last = (err && err.status ? 'HTTP ' + err.status + ' ' : '') + (err && err.message || err);
    if (epoch !== hlEpoch) return;
    hlFails++;
    hlSent = null;                                   // unknown state on the other side: start over next time
    hlSending = null;
    if (hlFails >= 3) hlGiveUp((err && err.status ? 'HTTP ' + err.status + ' ' : '') + (err && err.message ? err.message : 'helper did not answer') + ' (/api/hl/sync)');
    else setTimeout(hlSchedule, 300 * hlFails);
    return;
  }
  if (epoch !== hlEpoch) return;                     // the document changed meanwhile: nothing here is valid any more
  hlSending = null;
  if (ans && ans.too_large) { hlGiveUp('file is too large to colour'); return; }
  if (!ans || !ans.ok) {
    hlStat.resync++; hlStat.last = 'answer: ' + JSON.stringify(ans).slice(0, 120);
    hlSent = null;                                   // "resync": send the whole text next
    if (++hlFails >= 3) { hlGiveUp('the helper keeps asking for a resync'); return; }
    hlAgain = false;
    hlSchedule();
    return;
  }
  hlFails = 0;
  hlStat.ok++;
  applyPatch(text, ans.from, ans.lines);
  hlStat.applied++;
  if (hlAgain || layerText !== text || debtLo >= 0) { hlAgain = false; hlSchedule(); }
}

// The helper coloured lines [from, from+n) of `sent`. The layer may have been edited since: lines outside the
// edited region move with it, lines inside it are skipped (they are part of the next request anyway).
function applyPatch(sent, from, lines) {
  const toHtml = (arr) => arr.map((h) => '<span>' + h + '\n</span>').join('');
  const total = lines.length;
  if (layerText === sent) {
    if (from + total > hl.children.length) { hlSent = null; hlAgain = true; return; }
    replaceLines(from, total, toHtml(lines));
    debtCover(from, from + total);
  } else {
    const d = lineDelta(sent, layerText);
    if (!d) return;
    const shift = d.lines.length - d.removed;
    const lo = d.from, hi = d.from + d.removed;      // edited region, in the coordinates of `sent`
    const nBefore = Math.max(0, Math.min(total, lo - from));
    if (nBefore > 0) { replaceLines(from, nBefore, toHtml(lines.slice(0, nBefore))); debtCover(from, from + nBefore); }
    const startAfter = Math.max(from, hi);
    if (startAfter - from < total) {
      const part = lines.slice(startAfter - from);
      const target = startAfter + shift;
      if (target + part.length <= hl.children.length) { replaceLines(target, part.length, toHtml(part)); debtCover(target, target + part.length); }
      else { hlSent = null; hlAgain = true; }
    }
  }
  if (editor.value.length <= 300000 && hl.textContent !== editor.value + '\n') {
    paintPlain(editor.value);                        // must never happen; if it does, rebuild and colour again from scratch
    hlSent = null;
    hlAgain = true;
  }
}

// A code file that shows no colour at all 2.5 s after it was opened: say why (once), instead of staying plain silently.
let hlWatchShown = false;
function hlWatch() {
  const epoch = hlEpoch;
  setTimeout(() => {
    // Large mode has a separate visible-window colour pipeline. It intentionally never creates a
    // whole-document highlight session, so applying the small-file diagnostic here is a false alarm.
    if (bigMode || hlWatchShown || epoch !== hlEpoch || !codeLang || hlOff) return;
    const text = editor.value;
    if (!text.trim()) return;
    if (hl.querySelector('[style],[class^="token"]')) return;                    // coloured: nothing to say
    hlWatchShown = true;
    const why = [];
    if (text.length > HL_MAX_CHARS) why.push('the file is larger than ' + HL_MAX_CHARS.toLocaleString('en-US') + ' characters');
    const esc = text.split('\n').filter((l) => l.indexOf('\u001b') >= 0).length;
    if (esc) why.push(esc + ' line(s) contain ANSI escape codes (ESC) and are left plain so the text stays exact');
    if (hlStat.err || hlStat.resync) why.push('helper problem: ' + (hlStat.last || 'see counters'));
    if (!hlStat.ok) why.push('the helper never answered a colouring request (sent ' + hlStat.sent + ')');
    if (!why.length) why.push('nothing in this file matched a colour rule (' + text.split('\n').length.toLocaleString('en-US') + ' lines, type .' + docExt + ')');
    hlShowProblem('No colours in this .' + docExt + ' file', why.join('\n'));
  }, 2500);
}

// Leaving the page: let the helper drop this page's session (it also caps how many it keeps).
window.addEventListener('pagehide', () => {
  try {
    fetch('/api/hl/close', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-MD-Editor': '1' }, body: JSON.stringify({ doc: HL_DOC }) }).catch(() => {});
  } catch (e) { /* best effort */ }
});