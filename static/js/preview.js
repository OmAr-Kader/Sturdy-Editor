/* Markdown rendering: code blocks (coloured by the Rust helper), media, block-diffed preview.
   Classic script: top-level names are shared with the other files in static/js (load order is in index.html). */
'use strict';

/* ---------- Markdown + code blocks ---------- */
// Fence tags people actually type -> language names (used for the label; the helper resolves tags itself)
const ALIASES = {
  rs: 'rust', py: 'python', golang: 'go',
  kt: 'kotlin', kts: 'kotlin',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript',
  yml: 'yaml',
  psql: 'sql', pgsql: 'sql', plpgsql: 'sql', mysql: 'sql', sqlite: 'sql', tsql: 'sql',
  html: 'markup', xml: 'markup', svg: 'markup',
  patch: 'diff',
};
const LABELS = { markup: 'html', plain: 'text', '': 'text' };

marked.setOptions({ gfm: true, breaks: false });

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Memo cache limited by entry count AND total characters (key + value). A count alone is not
// enough: a few huge code blocks would pin megabytes. The newest entry always stays, so one
// oversized block is still found again by the repaint that follows the edit.
function sizedCache(maxEntries, maxChars) {
  const m = new Map();
  let chars = 0;
  return {
    get: (k) => m.get(k),
    set(k, v) {
      m.set(k, v);
      chars += k.length + v.length;
      while (m.size > 1 && (m.size > maxEntries || chars > maxChars)) {
        const [oldK, oldV] = m.entries().next().value;   // oldest first
        m.delete(oldK);
        chars -= oldK.length + oldV.length;
      }
      return v;
    },
  };
}

// Code blocks are coloured by the Rust helper (src/highlight.rs). A block shows as plain code first and is coloured as
// soon as the answer arrives; all blocks of one render go in a single request, and a block seen before is
// taken from this cache without any request.
const hlCache = sizedCache(400, 1000000);
let blockQueue = [];
let blockTimer = 0;

function queueBlock(item) {
  blockQueue.push(item);
  if (!blockTimer) blockTimer = setTimeout(flushBlocks, 0);
}

async function flushBlocks() {
  blockTimer = 0;
  const batch = blockQueue;
  blockQueue = [];
  if (!batch.length) return;
  const keys = [], items = [];
  batch.forEach((it) => {
    if (!keys.includes(it.key)) { keys.push(it.key); items.push({ mode: 'code', lang: it.raw, text: it.source }); }
  });
  let results = null;
  hlBlockStat.asked += items.length;
  try {
    results = (await api('/api/hl/blocks', { items }, 20000)).results;
  } catch (err) {
    hlBlockStat.failed++;
    // helper busy or restarting: try once more shortly, then leave the plain code as it is
    const again = batch.filter((it) => (it.tries = (it.tries || 0) + 1) < 3);
    again.forEach((it) => blockQueue.push(it));
    if (again.length && !blockTimer) blockTimer = setTimeout(flushBlocks, 1500);
    return;
  }
  batch.forEach((it) => {
    const r = results[keys.indexOf(it.key)];
    if (!r) return;
    if (r.ok) {
      hlBlockStat.coloured++;
      let html = hlCache.get(it.key);
      if (html === undefined) html = hlCache.set(it.key, r.lines.join('\n'));
      it.code.innerHTML = html;
      it.code.className = 'language-' + it.lang;
      it.pre.className = 'language-' + it.lang;
    } else {
      hlBlockStat.plain++;
      it.wrap.dataset.lang = 'text';                 // no colouring for this language
    }
  });
}

function enhanceCodeBlocks(root) {
  root.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement;
    const match = /(?:^|\s)language-([^\s]+)/.exec(code.className);
    const raw = match ? match[1].toLowerCase() : '';
    const lang = ALIASES[raw] || raw;
    const source = code.textContent.replace(/\n$/, '');

    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    wrap.dataset.lang = lang && lang !== 'plain' ? lang : 'text';   // corrected when the helper says it has no colouring

    const head = document.createElement('div');
    head.className = 'codehead';
    head.innerHTML =
      '<span class="lang"><span class="dot"></span>' +
      escapeHtml(LABELS[lang] || raw || 'text') +
      '</span><button type="button" class="copy" aria-label="Copy code">Copy</button>';

    pre.replaceWith(wrap);
    wrap.append(head, pre);

    if (!lang || lang === 'plain') { code.textContent = source; return; }
    const key = raw + '\u0000' + source;
    const hit = hlCache.get(key);
    if (hit !== undefined) {
      hlBlockStat.cached++;
      code.innerHTML = hit;
      code.className = 'language-' + lang;
      pre.className = 'language-' + lang;
      return;
    }
    code.textContent = source;
    queueBlock({ code, pre, wrap, key, raw, lang, source });
  });
}


/* ---------- Media: images, GIFs, videos ----------
   Local files are served by the md-editor server at /media/<full path> (relative paths resolve
   against the linked document's folder). Click opens the file in a new tab; GIFs and videos get
   a single play/pause button and no other controls. */
let mediaBase = '';   // folder of the linked document (absolute), '' when unknown
let mediaOn = false;  // server reachable, so /media exists
const VIDEO_RE = /\.(mp4|m4v|mov|3gp|webm|ogv)$/i;
const GIF_RE = /\.gif$/i;
const ICON_PLAY = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';

function mediaUrl(full) {
  const p = full.replace(/\\/g, '/').replace(/^\/+/, '');
  return '/media/' + p.split('/').map(encodeURIComponent).join('/');
}

// -> { show, open, full } or null when the source is not a local file we can serve.
function resolveMedia(src) {
  if (!src) return null;
  if (/^(https?:)?\/\//i.test(src)) return /^\/\//.test(src) ? null : { show: src, open: src, full: src };
  if (/^(data|blob|javascript):/i.test(src) || src[0] === '#') return null;
  if (!mediaOn) return null;
  let p = src.replace(/^file:\/\//i, '').split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch (e) { /* keep as typed */ }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);           // file:///C:/x
  if (p.startsWith('~/') || p === '~') return null;           // let the browser show it broken rather than guess
  if (!isAbs(p)) {
    if (!mediaBase) return null;
    p = mediaBase.replace(/[\\/]$/, '') + '/' + p.replace(/^\.\//, '');
  }
  const url = mediaUrl(p);
  return { show: url, open: url, full: p };
}

const svgBtn = (paused) => ({ html: paused ? ICON_PLAY : ICON_PAUSE, label: paused ? 'Play' : 'Pause' });
function setBtn(btn, paused) {
  const b = svgBtn(paused);
  btn.innerHTML = b.html; btn.setAttribute('aria-label', b.label); btn.title = b.label;
}

// Broken media: say why, on the page itself (HTTP status from the server, and the path that was tried)
async function markBad(wrap, info, what) {
  wrap.classList.add('media-bad');
  let why = '';
  try {
    const r = await fetch(info.show.split('#')[0], { method: 'HEAD' });
    if (!r.ok) why = ` (${r.status}${r.status === 404 ? ' file not found' : r.status === 415 ? ' unsupported type' : r.status === 403 ? ' blocked: on macOS allow the app that started md-editor in System Settings > Privacy & Security > Files and Folders' : ''})`;
    else why = ' (file found, but the browser cannot decode it)';
  } catch (e) { why = ' (server not reachable)'; }
  const msg = `${what}${why}: ${info.full}`;
  wrap.title = msg;
  wrap.dataset.msg = msg;
}

function enhanceMedia(root) {
  root.querySelectorAll('img, video').forEach((el) => {
    if (el.closest('.media')) return;
    const isVideoEl = el.tagName === 'VIDEO';
    const orig = isVideoEl ? (el.getAttribute('src') || (el.querySelector('source') || {}).src || '') : el.getAttribute('src') || '';
    const r = resolveMedia(orig);
    const bare = orig.split(/[?#]/)[0];
    const kind = isVideoEl || VIDEO_RE.test(bare) ? 'video' : GIF_RE.test(bare) ? 'gif' : 'img';
    if (!r && kind !== 'video') return;
    const info = r || { show: orig, open: orig, full: orig };
    const alt = el.getAttribute('alt') || '';
    const inLink = !!el.closest('a');

    const wrap = document.createElement('span');
    wrap.className = 'media media-' + kind;
    wrap.dataset.orig = orig;
    wrap.dataset.kind = kind;
    if (alt) wrap.dataset.alt = alt;
    if (!inLink) { wrap.dataset.open = info.open; wrap.title = 'Open in new tab: ' + info.full; }

    let node;
    if (kind === 'video') {
      node = document.createElement('video');
      node.preload = 'metadata';
      node.playsInline = true;
      node.dataset.msrc = info.show + (info.show.includes('#') ? '' : '#t=0.001'); // first frame; real src is set once attached (activateMedia)
      node.setAttribute('aria-label', alt || 'video');
    } else {
      node = document.createElement('img');
      node.dataset.msrc = info.show; // real src is set once attached (activateMedia)
      node.alt = alt;
    }
    node.draggable = false;
    wrap.append(node);
    if (kind !== 'video') {
      // Safari collapses an <img> that has max-width:100% inside a shrink-to-fit box to 0px wide.
      // Give the box the image's real width once it has loaded; CSS caps it at the preview width.
      node.addEventListener('load', () => { if (node.naturalWidth) wrap.style.width = node.naturalWidth + 'px'; });
    }

    if (kind === 'gif') {
      const cv = document.createElement('canvas'); // frozen frame shown while paused
      cv.className = 'media-freeze';
      wrap.append(cv);
    }
    if (kind !== 'img') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mbtn';
      setBtn(btn, kind === 'video');
      wrap.append(btn);
      if (kind === 'video') {
        const sync = () => setBtn(btn, node.paused);
        node.addEventListener('play', sync); node.addEventListener('pause', sync); node.addEventListener('ended', sync);
        node.addEventListener('error', () => markBad(wrap, info, 'Cannot play'));
      } else {
        node.addEventListener('error', () => markBad(wrap, info, 'Cannot load GIF'));
      }
    } else {
      node.addEventListener('error', () => markBad(wrap, info, 'Cannot load'));
    }
    el.replaceWith(wrap);
  });
}

// Sanitized HTML is built in a detached fragment that belongs to DOMPurify's inert document.
// Safari/WebKit drops loads that start for <img>/<video> while they sit there, so the real `src`
// is only assigned here, after the nodes are in the visible preview.
function activateMedia(root) {
  root.querySelectorAll('[data-msrc]').forEach((n) => {
    const u = n.dataset.msrc;
    n.removeAttribute('data-msrc');
    n.src = u;
  });
}

function toggleMedia(wrap) {
  if (wrap.dataset.kind === 'video') {
    const v = wrap.querySelector('video');
    if (v.paused) v.play().catch(() => {}); else v.pause();
  } else if (wrap.dataset.kind === 'gif') {
    const img = wrap.querySelector('img'), cv = wrap.querySelector('canvas'), btn = wrap.querySelector('.mbtn');
    const freezing = !wrap.classList.contains('is-paused');
    if (freezing) {
      if (!img.naturalWidth) return;
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      try { cv.getContext('2d').drawImage(img, 0, 0); } catch (e) { return; }
    }
    wrap.classList.toggle('is-paused', freezing);
    setBtn(btn, freezing);
  }
}

function enhance(root) { enhanceCodeBlocks(root); enhanceMedia(root); }

// `preview` is declared with the other element lookups near the top of this file
document.addEventListener('click', (ev) => {
  const t = ev.target;
  if (!(t instanceof Element) || !t.closest('#preview')) return;
  const btn = t.closest('.mbtn');
  if (btn) { ev.preventDefault(); ev.stopPropagation(); toggleMedia(btn.closest('.media')); return; }
  const a = t.closest('a[href]');
  if (a) { ev.preventDefault(); openPreviewLink(a.getAttribute('href') || ''); return; }
  const m = t.closest('[data-open]');
  if (m) window.open(m.dataset.open, '_blank', 'noopener');
});

// A link in the preview must never replace the editor page itself (the draft would be reloaded away).
// #fragment links scroll inside the preview; anything else is handed to the system as a new window.
const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
function openPreviewLink(href) {
  if (href[0] === '#') {
    const want = decodeURIComponent(href.slice(1)).toLowerCase();
    const target = Array.from(preview.querySelectorAll('h1,h2,h3,h4,h5,h6')).find((h) => slug(h.textContent) === want || h.id === want);
    if (target) previewPane.scrollTop = target.offsetTop - 12;
    return;
  }
  if (/^(javascript|data|vbscript):/i.test(href)) return;
  window.open(href, '_blank', 'noopener');
}

function setMediaContext(dir, on) {
  if (dir === mediaBase && on === mediaOn) return;
  mediaBase = dir; mediaOn = on;
  previewItems = null;      // cached blocks hold URLs for the old folder
  scheduleRender();
}

/* Preview: rendered per top-level block and diffed, so an edit rebuilds only the blocks that
   changed (the old code replaced the entire preview DOM on every keystroke: ~0.5 s of layout
   on a 100 KB document). Raw HTML blocks can span several blocks (<details> ... </details>
   around Markdown), and link definitions affect other blocks, so those cases fall back to one
   whole-document render. */
let previewItems = null; // [{ key, nodes }] describing #preview, or null when built in one piece
let previewLinks = '';

function renderPreviewWhole(src) {
  preview.innerHTML = DOMPurify.sanitize(marked.parse(src));
  enhance(preview);
  previewItems = null;
}

function blockNodes(tok, links) {
  const html = marked.parser(Object.assign([tok], { links }));
  const frag = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
  enhance(frag);
  return Array.from(frag.childNodes);
}

// From scratch: one sanitize pass over every block (per-block sanitizing is ~2x slower for the
// thousands of blocks in a big file), cut back into blocks at marker elements. Returns false
// if the markers don't line up (e.g. someone typed the same inline HTML), so the caller can
// fall back to a whole render.
function buildPreview(next, links) {
  const SEP = '<hr data-mdsep>';
  const html = next.map((it) => marked.parser(Object.assign([it.tok], { links })) + SEP).join('');
  const frag = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
  enhance(frag);
  const groups = [[]];
  for (const n of Array.from(frag.childNodes)) {
    if (n.nodeType === 1 && n.tagName === 'HR' && n.hasAttribute('data-mdsep')) groups.push([]);
    else groups[groups.length - 1].push(n);
  }
  groups.pop(); // empty tail after the last marker
  if (groups.length !== next.length) return false;
  const out = document.createDocumentFragment();
  next.forEach((it, i) => { it.nodes = groups[i]; groups[i].forEach((n) => out.append(n)); });
  preview.replaceChildren(out);
  previewItems = next.map(({ key, nodes }) => ({ key, nodes }));
  return true;
}

function renderPreview(src) {
  const toks = marked.lexer(src);
  if (toks.some((t) => t.type === 'html')) return renderPreviewWhole(src);
  const links = toks.links || {};
  const sig = JSON.stringify(links);
  if (sig !== previewLinks) { previewItems = null; previewLinks = sig; }

  const next = toks.filter((t) => t.type !== 'space').map((t) => ({ key: t.type + '\u0000' + t.raw, tok: t, nodes: null }));
  let prev = previewItems;
  if (!prev) {
    preview.replaceChildren();
    return buildPreview(next, links) || renderPreviewWhole(src);
  }

  let head = 0;
  const max = Math.min(prev.length, next.length);
  while (head < max && prev[head].key === next[head].key) head++;
  let tail = 0;
  while (tail < max - head && prev[prev.length - 1 - tail].key === next[next.length - 1 - tail].key) tail++;

  // first node that belongs to an untouched block after the change (null = append at the end)
  let anchor = null;
  for (let k = prev.length - tail; k < prev.length && !anchor; k++) anchor = prev[k].nodes[0] || null;
  for (let k = head; k < prev.length - tail; k++) prev[k].nodes.forEach((n) => n.remove());

  for (let k = 0; k < head; k++) next[k].nodes = prev[k].nodes;
  for (let k = 0; k < tail; k++) next[next.length - 1 - k].nodes = prev[prev.length - 1 - k].nodes;
  for (let k = head; k < next.length - tail; k++) {
    const nodes = blockNodes(next[k].tok, links);
    next[k].nodes = nodes;
    nodes.forEach((n) => preview.insertBefore(n, anchor));
  }
  previewItems = next.map(({ key, nodes }) => ({ key, nodes }));
}

function render() {
  // the editor layer first: whatever happens to the preview below, typing must always show its colours
  paintEditor();
  verifyEditorPaint();
  if (!codeLang) {
    renderPreview(editor.value);
    activateMedia(preview);
  }
  updateStats();
}

let renderTimer = 0;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 70);
}
