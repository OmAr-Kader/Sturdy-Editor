/* Inline writing suggestions (macOS predictive text) and spellcheck in the Markdown editor.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   Why this file exists: the editor is a textarea (native typing, IME, undo, spellcheck) with #hl stacked on top
   repainting the same glyphs in token colours. WebKit lays an inline suggestion out INSIDE the textarea only.
   When the suggestion wraps onto a new line it pushes every later line down, but #hl does not know, so the
   two copies of the text drift apart (the "double text / offset" glitch). The guard below notices that drift
   and hides the colour layer until the suggestion is accepted or dismissed. The native text stays readable
   because the textarea always paints its own opaque text. */
'use strict';

const TAB_NATIVE_FIRST = true;   // false = Tab always indents (suggestions can then only be accepted another way)
const tabSink = $('#tabSink');
let suggActive = false;
let tabProbe = false, tabProbeTimer = 0, suggTimer = 0;

// Markdown prose gets spellcheck + suggestions; code files get neither (squiggles and predictions are noise there).
function typingAssist() {
  const on = !codeLang;
  editor.spellcheck = on;
  editor.setAttribute('writingsuggestions', String(on));
  if (!on) setSuggActive(false);
}

function setSuggActive(on) {
  if (on === suggActive) return;
  suggActive = on;
  editor.parentElement.classList.toggle('sugg', on);
}

// scrollHeight is clamped to the box height for a short document, so measure again with temporary extra room.
function textBlockHeight(el) {
  const room = el.clientHeight + 400;
  el.style.paddingBottom = room + 'px';
  const h = el.scrollHeight - room;
  el.style.paddingBottom = '';
  return h;
}

function checkSuggestion() {
  if (codeLang || document.activeElement !== editor) { setSuggActive(false); return; }
  let a = editor.scrollHeight, b = hl.scrollHeight;
  if (a === b && a <= editor.clientHeight + 1) { a = textBlockHeight(editor); b = textBlockHeight(hl); }
  setSuggActive(a - b >= LH() * 0.5);   // a suggestion only ever adds whole lines to the textarea
}

editor.addEventListener('focus', () => { clearInterval(suggTimer); suggTimer = setInterval(checkSuggestion, 120); });
editor.addEventListener('blur', () => { clearInterval(suggTimer); setSuggActive(false); });
editor.addEventListener('input', () => requestAnimationFrame(checkSuggestion));

/* Tab: WebKit accepts a visible suggestion with Tab, but only if the page does not cancel the key.
   When a suggestion is plausible (caret at the end of a text line) the key is left alone. If nothing was
   accepted, WebKit moves focus to #tabSink; that is the signal to take focus back and indent instead. */
function likelySuggestion() {
  if (!TAB_NATIVE_FIRST || codeLang) return false;
  if (suggActive) return true;
  const v = editor.value, p = editor.selectionStart;
  if (p !== editor.selectionEnd || p === 0) return false;
  const eol = v.indexOf('\n', p);
  if ((eol === -1 ? v.length : eol) !== p) return false;               // text follows the caret on this line
  if (v.slice(v.lastIndexOf('\n', p - 1) + 1, p).trim() === '') return false;   // empty / whitespace-only line
  return !insideFence(v, p);
}

function armTabProbe() {
  tabProbe = true;
  clearTimeout(tabProbeTimer);
  tabProbeTimer = setTimeout(() => { tabProbe = false; }, 500);
}

tabSink.addEventListener('focus', () => {
  const wasTab = tabProbe;
  tabProbe = false;
  clearTimeout(tabProbeTimer);
  editor.focus({ preventScroll: true });
  if (wasTab) indentSelection(false);
});
