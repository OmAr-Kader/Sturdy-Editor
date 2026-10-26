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

// Keep WebKit's native spelling and inline completion available in every file mode. The alignment
// probe below is only needed for Markdown's overlaid colours; native assistance itself stays on.
function typingAssist() {
  editor.spellcheck = true;
  editor.setAttribute('writingsuggestions', 'true');
}

function setSuggActive(on) {
  if (on === suggActive) return;
  suggActive = on;
  scroller.classList.toggle('sugg', on);
}

/* The textarea is stretched over #hl and never scrolls, so the height of the text inside it is read by giving it
   temporary extra bottom padding (its box is fixed, so the text then overflows and scrollHeight reports it).
   #hl is in the normal flow: its own height minus its bottom padding is its text height. */
function textareaTextHeight() {
  const room = editor.clientHeight + 400;
  editor.style.paddingBottom = room + 'px';
  const h = editor.scrollHeight - room;
  editor.style.paddingBottom = '';
  return h;
}
function hlTextHeight() {
  return hl.offsetHeight - (parseFloat(getComputedStyle(hl).paddingBottom) || 0);
}

// A suggestion is only ever drawn at the caret, at the end of a line of text. Anywhere else there is nothing to measure.
function caretAtTextEnd() {
  const v = editor.value, p = editor.selectionStart;
  if (p !== editor.selectionEnd || p === 0) return false;
  const eol = v.indexOf('\n', p);
  return (eol === -1 ? v.length : eol) === p;
}

function checkSuggestion() {
  if (bigMode || codeLang || document.activeElement !== editor || !caretAtTextEnd()) { setSuggActive(false); return; }
  // a suggestion only ever adds whole lines to the textarea
  setSuggActive(textareaTextHeight() - hlTextHeight() >= LH() * 0.5);
}

editor.addEventListener('focus', () => { clearInterval(suggTimer); suggTimer = setInterval(checkSuggestion, 150); });
editor.addEventListener('blur', () => { clearInterval(suggTimer); setSuggActive(false); });
editor.addEventListener('input', () => requestAnimationFrame(checkSuggestion));

/* Tab: WebKit accepts a visible suggestion with Tab, but only if the page does not cancel the key.
   When a suggestion is plausible (caret at the end of a text line) the key is left alone. If nothing was
   accepted, WebKit moves focus to #tabSink; that is the signal to take focus back and indent instead. */
function likelySuggestion() {
  if (!TAB_NATIVE_FIRST) return false;
  if (suggActive) return true;
  if (bigMode) return false; // CodeMirror owns Tab and completion behavior in large mode.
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
