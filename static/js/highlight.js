/* Editor colour layer (#hl) and its scroll sync.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Editor highlighting (layer behind the transparent textarea) ---------- */
const span = (cls, s) => `<span class="${cls}">${escapeHtml(s)}</span>`;

const INLINE_RE = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\s][^*\n]*\*|\[[^\]\n]*\]\([^)\n]*\)/g;

function inlineMd(text) {
  let out = '', last = 0, m;
  INLINE_RE.lastIndex = 0;
  while ((m = INLINE_RE.exec(text))) {
    out += escapeHtml(text.slice(last, m.index));
    const t = m[0];
    const cls = t[0] === '`' ? 'md-code'
      : t.startsWith('**') || t.startsWith('__') ? 'md-bold'
      : t[0] === '[' ? 'md-link' : 'md-em';
    out += span(cls, t);
    last = m.index + t.length;
    if (t.length === 0) INLINE_RE.lastIndex++;
  }
  return out + escapeHtml(text.slice(last));
}

function lineMd(line) {
  let m;
  if (/^ {0,3}#{1,6}(\s|$)/.test(line)) return span('md-h', line);
  if (/^ {0,3}([-*_])( ?\1){2,}\s*$/.test(line)) return span('md-hr', line);
  if ((m = /^(\s*>+\s?)/.exec(line))) return span('md-quote', m[1]) + inlineMd(line.slice(m[1].length));
  if ((m = /^(\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s)?)/.exec(line))) {
    return span('md-list', m[1]) + inlineMd(line.slice(m[1].length));
  }
  if (/^\s*\|.*\|\s*$/.test(line)) {
    return line.split(/(\|)/).map((p) => (p === '|' ? span('md-table', p) : inlineMd(p))).join('');
  }
  return inlineMd(line);
}

// The source is cut into chunks (a paragraph up to its blank line, or a whole fenced block).
// Each chunk's HTML is memoized by its text, and the overlay only touches chunks that changed,
// so an edit costs O(changed chunk) instead of rebuilding and re-laying-out the whole document.
const chunkCache = sizedCache(4000, 2000000);
function memo(key, build) {
  const hit = chunkCache.get(key);
  return hit !== undefined ? hit : chunkCache.set(key, build());
}

// Every line ends with '\n' (the last one too, so a trailing empty line stays measurable).
function paragraphHtml(lines) {
  let out = '';
  for (const line of lines) out += lineMd(line) + '\n';
  return out;
}

function fenceHtml(lines, open) {
  const raw = open[3].toLowerCase();
  const lang = ALIASES[raw] || raw;
  const grammar = Prism.languages[lang];
  const fenceChar = open[2][0], fenceLen = open[2].length;
  const closeRe = new RegExp('^ {0,3}\\' + fenceChar + '{' + fenceLen + ',}\\s*$');

  // opening fence line, language tag colored separately
  const prefixLen = open[1].length + open[2].length;
  const tagMatch = /^([ \t]*)([^\s`]*)(.*)$/.exec(lines[0].slice(prefixLen));
  let out = '<span class="md-fence">' + escapeHtml(lines[0].slice(0, prefixLen) + tagMatch[1]) +
    '<span class="md-lang">' + escapeHtml(tagMatch[2]) + '</span>' + escapeHtml(tagMatch[3]) + '</span>\n';

  let i = 1;
  const body = [];
  while (i < lines.length && !closeRe.test(lines[i])) { body.push(lines[i]); i++; }
  if (body.length) {
    const code = body.join('\n');
    out += (grammar ? prismHtml(code, lang, grammar) : escapeHtml(code)) + '\n';
  }
  if (i < lines.length) out += span('md-fence', lines[i]) + '\n';
  return out;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)/;

/** Returns one HTML string per chunk; concatenated they equal the old whole-document output. */
const CODE_HL_MAX = 400000;   // beyond this a whole-file Prism pass gets slow: show it uncolored
function highlightChunks(src) {
  if (codeLang) {
    const grammar = Prism.languages[codeLang];
    const html = grammar && src.length <= CODE_HL_MAX ? prismHtml(src, codeLang, grammar) : escapeHtml(src);
    return [html + '\n'];   // trailing newline keeps a last empty line measurable, like the Markdown path
  }
  const lines = src.split('\n');
  const chunks = [];
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const key = 'p\u0000' + para.join('\n');
    const p = para;
    chunks.push(memo(key, () => paragraphHtml(p)));
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const open = FENCE_OPEN.exec(lines[i]);
    if (!open) {
      para.push(lines[i]);
      if (lines[i].trim() === '') flushPara();
      i++;
      continue;
    }
    flushPara();
    const closeRe = new RegExp('^ {0,3}\\' + open[2][0] + '{' + open[2].length + ',}\\s*$');
    let j = i + 1;
    while (j < lines.length && !closeRe.test(lines[j])) j++;
    const block = lines.slice(i, Math.min(j + 1, lines.length)); // includes the closing fence if present
    chunks.push(memo('f\u0000' + block.join('\n'), () => fenceHtml(block, open)));
    i = j + 1;
  }
  flushPara();
  return chunks;
}

let paintedChunks = [];
function paintEditor() {
  const next = highlightChunks(editor.value);
  const prev = paintedChunks;
  let head = 0;
  const max = Math.min(prev.length, next.length);
  while (head < max && prev[head] === next[head]) head++;
  let tail = 0;
  while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;

  if (head === prev.length && head === next.length) return syncHlScroll(); // nothing changed

  const kids = hl.children;
  const stop = prev.length - tail;
  const anchor = tail ? kids[stop] : null;          // first untouched chunk after the change
  for (let k = stop - 1; k >= head; k--) kids[k].remove();
  let html = '';
  for (let k = head; k < next.length - tail; k++) html += '<span>' + next[k] + '</span>';
  if (html) {
    if (anchor) anchor.insertAdjacentHTML('beforebegin', html);
    else hl.insertAdjacentHTML('beforeend', html);
  }
  paintedChunks = next;
  syncHlScroll();
}
function syncHlScroll() {
  const h = editor.clientHeight + 'px';
  if (hl.style.height !== h) hl.style.height = h;
  if (hl.scrollTop !== editor.scrollTop) hl.scrollTop = editor.scrollTop;
  if (hl.scrollLeft !== editor.scrollLeft) hl.scrollLeft = editor.scrollLeft;
  if (app.dataset.view === 'compare') dlin.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
}
