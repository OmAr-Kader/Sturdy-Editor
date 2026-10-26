/* View modes, diff against disk, scroll sync.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- View mode & theme ----------
   Markdown: Edit | Split | Compare | Preview.  Code files: Edit | Compare.
   The choice is remembered per file type. Compare needs a file on disk (a linked document) and the
   server, because the diff is computed by the Rust `similar` crate (/api/diff). */
const VIEWS_MD = ['edit', 'split', 'compare', 'preview'];
const VIEWS_CODE = ['edit', 'compare'];
const compareBtn = document.querySelector('.seg button[data-view="compare"]');
const viewKey = () => KEYS.view + (codeLang ? '.code' : '');
const defaultView = () => (codeLang || matchMedia('(max-width: 820px)').matches ? 'edit' : 'split');
let wanted = '';          // the user's choice; kept while Compare is unavailable (e.g. before the link is restored)
let baseline = null;      // the file as it is on disk (LF); null = not read yet
let baselineMtime = null; // server tag for baseline; lets /api/diff avoid returning it every tick

const compareOk = () => !!(link && serverRoot);
function validView(v) {
  if (!(codeLang ? VIEWS_CODE : VIEWS_MD).includes(v)) v = defaultView();
  if (v === 'compare' && !compareOk()) v = codeLang ? 'edit' : 'split';
  return v;
}

async function readDisk() {
  if (bigMode && link) {
    const meta = await api('/api/filemeta', { path: link.path }, 8000);
    if (meta.bytes > MAX_NATIVE_FILE_SIZE) {
      let offset = 0, pendingCr = '';
      const chunks = [];
      while (offset < meta.bytes) {
        const part = await api('/api/readrange', { path: link.path, offset, length: BIG_CHUNK }, 15000);
        let chunk = pendingCr + (part.content || '');
        pendingCr = !part.done && chunk.endsWith('\r') ? '\r' : '';
        if (pendingCr) chunk = chunk.slice(0, -1);
        chunks.push(chunk.replace(/\r\n/g, '\n'));
        offset = part.next;
        if (part.done) break;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return { text: lfText(chunks.join('')), mtime: meta.mtime || null };
    }
  }
  const r = await api('/api/read', { path: link.path }, 8000);
  return { text: lfText(r.content), mtime: r.mtime || null };
}
async function loadBigCompareFromDisk() {
  const disk = await readDisk();
  baselineMtime = disk.mtime;
  showBigCompare(disk.text);
  return disk.text;
}
async function ensureBaseline() {
  if (baseline !== null) return true;
  try {
    const disk = await readDisk();
    baseline = disk.text;
    baselineMtime = disk.mtime;
    return true;
  } catch (err) { setStatus(`Compare: could not read the file on disk: ${err.message}`, true); return false; }
}
function setBaseline(text, mtime = null) {
  baseline = text;
  baselineMtime = mtime;
  if (app.dataset.view === 'compare') scheduleDiff(0);
}

function applyView(v) {
  app.dataset.view = v;
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  if (bigMode && (v === 'split' || v === 'preview')) scheduleBigPreview();
  if (bigMode && v === 'compare') {
    if (baseline !== null) showBigCompare(baseline);
    else loadBigCompareFromDisk().catch((err) => setStatus(`Compare: ${err.message}`, true));
  }
  if (v === 'compare') scheduleDiff(0);
}
async function setView(view, persist = true) {
  if (persist) { wanted = view; store.set(viewKey(), view); }
  let v = validView(view);
  if (v === 'compare' && !bigMode && !(await ensureBaseline())) v = codeLang ? 'edit' : 'split';
  applyView(v);
}
// Re-evaluates the wanted view (link restored, server found, file type changed, link lost).
function refreshView() {
  if (compareBtn) {
    compareBtn.disabled = !compareOk();
    compareBtn.title = compareOk() ? 'Edits on the left, the file on disk on the right'
      : 'Compare needs a linked file (open or drop a file) and the md-editor server';
  }
  if (validView(wanted) !== app.dataset.view) setView(wanted, false);
}
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

/* ---------- Compare: render the diff from /api/diff ---------- */
let diffSeq = 0, diffTimer = 0, cmpMap = [];
const LH = () => parseFloat(getComputedStyle(editor).lineHeight) || 23.8;   // same value --lh gives the editor and the diff rows
const segHtml = (s) => s.map(([e, t]) => (e ? `<em>${escapeHtml(t)}</em>` : escapeHtml(t))).join('');

cmpCopy.addEventListener('click', () => {
  if (baseline === null) return;
  copyText(baseline).then(() => {
    cmpCopy.textContent = 'Copied';
    setTimeout(() => { cmpCopy.textContent = 'Copy'; }, 1400);
  });
});

function scheduleDiff(ms = 150) { clearTimeout(diffTimer); diffTimer = setTimeout(runDiff, ms); }
async function runDiff() {
  if (bigMode) {
    if (app.dataset.view !== 'compare') return;
    if (!bigCompare) await loadBigCompareFromDisk();
    cmpLabel.textContent = dirty ? 'On disk · original' : 'On disk · no changes';
    return;
  }
  if (app.dataset.view !== 'compare' || baseline === null) return;
  const seq = ++diffSeq, text = lfText(editor.value);
  const req = link.kind === 'server'
    ? { path: link.path, mtime: baselineMtime, new: text }
    : { old: baseline, new: text };
  let r;
  try { r = await api('/api/diff', req, 10000); }
  catch (err) { setStatus(`Compare failed: ${err.message}`, true); return; }
  if (seq !== diffSeq || app.dataset.view !== 'compare') return;   // a newer edit already asked again
  let old = baseline;
  if (typeof r.old === 'string') {
    old = lfText(r.old);
    baseline = old;
    dirty = lfText(editor.value) !== baseline;
    showLink();
  }
  if (r.mtime) baselineMtime = r.mtime;
  paintCompare(old, r);
}
// The original gets the same coloring as the editor (code languages and the Markdown highlighter, both done by the
// Rust helper), one HTML string per line. It shows plain at once and is painted again when the colours arrive.
let cmpHl = { src: null, key: null, lines: null };
let cmpLast = null;
function originalLines(old) {
  const key = (codeLang ? 'code:' + docExt : 'md');
  if (cmpHl.src === old && cmpHl.key === key) return cmpHl.lines || old.split('\n').map(escapeHtml);
  cmpHl = { src: old, key, lines: null };
  colourOriginal(old, key);
  return old.split('\n').map(escapeHtml);
}
async function colourOriginal(old, key) {
  try {
    const r = await api('/api/hl/blocks', { items: [{ mode: codeLang ? 'code' : 'md', lang: codeLang ? docExt : null, text: old }] }, 30000);
    const res = r.results && r.results[0];
    if (cmpHl.src !== old || cmpHl.key !== key) return;                  // another file / type meanwhile
    if (!res || !res.ok || res.lines.length !== old.split('\n').length) return;
    cmpHl.lines = res.lines;
    if (cmpLast && cmpLast.old === old && app.dataset.view === 'compare') paintCompare(cmpLast.old, cmpLast.r);
  } catch (err) { /* stays plain */ }
}
// Marks changed words (<em>) inside an already colored line, closing <em> around every tag so nesting stays valid.
function withEmphasis(html, segs) {
  if (!segs.some((s) => s[0])) return html;
  const mask = [];
  segs.forEach(([e, t]) => { for (let i = 0; i < t.length; i++) mask.push(e); });
  let out = '', pos = 0, em = false;
  const put = (text) => {
    const e = !!mask[pos++];
    if (e && !em) { out += '<em>'; em = true; } else if (!e && em) { out += '</em>'; em = false; }
    out += text;
  };
  const re = /<[^>]+>|&[#\w]+;|[^<&]+|&/g;
  let m;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (tok[0] === '<') { if (em) { out += '</em>'; em = false; } out += tok; }
    else if (tok.length > 1 && tok[0] === '&') put(tok);
    else for (let i = 0; i < tok.length; i++) put(tok[i]);
  }
  return em ? out + '</em>' : out;
}

function paintCompare(old, r) {
  cmpLast = { old, r };
  cmpMap = r.map || [];
  // left: highlight bars behind the editor text (same font, so word marks line up)
  dlin.innerHTML = r.new.map((l) => `<div class="dl" style="top:calc(var(--padt) + ${l.i} * var(--lh))">${segHtml(l.s)}</div>`).join('');
  // right: the whole original file, nothing cut; changed lines marked
  const marks = new Map(r.old.map((l) => [l.i, l.s]));
  cmpEl.innerHTML = originalLines(old).map((h, i) => (marks.has(i)
    ? `<div class="cl del">${withEmphasis(h, marks.get(i))}</div>`
    : `<div class="cl">${h}</div>`)).join('');
  cmpLabel.textContent = r.new.length || r.old.length ? `On disk · +${r.new.length} −${r.old.length}` : 'On disk · no changes';
  cmpFromEditor();
}

/* ---------- Scroll sync (proportional, both ways) ---------- */
let syncing = null;
function sync(from, to) {
  if (syncing && syncing !== from) return;
  syncing = from;
  const max = from.scrollHeight - from.clientHeight;
  const ratio = max > 0 ? from.scrollTop / max : 0;
  to.scrollTop = ratio * (to.scrollHeight - to.clientHeight);
  clearTimeout(sync.t);
  sync.t = setTimeout(() => { syncing = null; }, 90);
}
// Compare: both sides follow the same code, mapped line by line from the diff
function cmpFromEditor() {
  const lh = LH(), y = scroller.scrollTop, idx = Math.floor(y / lh);
  const line = cmpMap.length ? (cmpMap[Math.min(idx, cmpMap.length - 1)] ?? idx) : idx;
  cmpPane.scrollTop = line * lh + (y - idx * lh);
}
function editorFromCmp() {
  const lh = LH(), y = cmpPane.scrollTop, line = Math.floor(y / lh);
  let lo = 0, hi = cmpMap.length;                       // first new line whose old line is >= `line`
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cmpMap[mid] < line) lo = mid + 1; else hi = mid; }
  scroller.scrollTop = (cmpMap.length ? lo : line) * lh + (y - line * lh);
}
const cmpScroll = (from, fn) => () => {
  if (app.dataset.view !== 'compare' || (syncing && syncing !== from)) return;
  syncing = from; fn();
  clearTimeout(sync.t); sync.t = setTimeout(() => { syncing = null; }, 90);
};
const editorCmpScroll = cmpScroll(scroller, cmpFromEditor);
// One scroll listener for the editor's scroller; the colour layer and diff bars scroll with it natively.
scroller.addEventListener('scroll', () => {
  editorCmpScroll();
  if (app.dataset.view === 'split') sync(scroller, previewPane);
});
cmpPane.addEventListener('scroll', cmpScroll(cmpPane, editorFromCmp));
previewPane.addEventListener('scroll', () => { if (app.dataset.view === 'split') sync(previewPane, scroller); });
