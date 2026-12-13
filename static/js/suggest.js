// static/js/suggest.js

/* Tab and the native inline writing suggestions (macOS predictive text).
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html).

   The CM6 wrapper keeps spellcheck / writingsuggestions (and the other typing-assist attributes) on
   the editable surface, so WebKit draws its inline suggestion inside the editor itself — there is no
   overlay to keep in step any more and nothing to measure. What is left of the old file is the Tab
   hand-off: when a suggestion is plausible the key is NOT consumed, so WebKit can accept it with Tab;
   if nothing was accepted, focus lands on #tabSink (the next focusable element), which is the signal
   to take focus back and indent instead. */
'use strict';

const tabSink = $('#tabSink');
let tabProbe = false, tabProbeTimer = 0;

// A suggestion is only plausible with one caret at the end of a non-empty text line, outside a fence
// (checked against the CodeMirror state; called by the editor's Tab binding and the wrapper's nativeTab).
function likelySuggestion(view) {
  if (codeLang) return false;   // no Markdown fences in a code file
  const sel = view.state.selection;
  if (sel.ranges.length > 1 || !sel.main.empty) return false;
  const pos = sel.main.head;
  if (pos === 0) return false;
  const doc = view.state.doc;
  const line = doc.lineAt(pos);
  if (line.to !== pos) return false;                                  // text follows the caret on this line
  if (line.text.slice(0, pos - line.from).trim() === '') return false; // empty / whitespace-only line
  return !insideFence(view.state, pos);
}

function armTabProbe() {
  tabProbe = true;
  clearTimeout(tabProbeTimer);
  tabProbeTimer = setTimeout(() => { tabProbe = false; }, 500);
}

// WebKit moved focus here because Tab was not consumed and no suggestion was accepted: take focus
// back and (when it really was a Tab press) indent instead.
tabSink.addEventListener('focus', () => {
  const wasTab = tabProbe;
  tabProbe = false;
  clearTimeout(tabProbeTimer);
  ed.focus();
  if (wasTab) indentSelection(ed.view, false);
});
