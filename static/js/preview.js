// static/js/preview.js

/* Markdown rendering: Rust returns per-block HTML (code blocks already coloured), media, block-diffed preview.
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

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Fallback wrapper for a raw <pre><code> that did not come from the Rust renderer. Highlighting is
// done in Rust now; this only keeps the .codeblock/.codehead/.copy contract for any leftover markup.
function enhanceCodeBlocks(root) {
  root.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement;
    if (pre.closest('.codeblock')) return;
    const match = /(?:^|\s)language-([^\s]+)/.exec(code.className);
    const raw = match ? match[1].toLowerCase() : '';
    const lang = ALIASES[raw] || raw;

    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    wrap.dataset.lang = lang && lang !== 'plain' ? lang : 'text';

    const head = document.createElement('div');
    head.className = 'codehead';
    head.innerHTML =
      '<span class="lang"><span class="dot"></span>' +
      escapeHtml(LABELS[lang] || raw || 'text') +
      '</span><button type="button" class="copy" aria-label="Copy code">Copy</button>';

    pre.replaceWith(wrap);
    wrap.append(head, pre);
    code.textContent = code.textContent.replace(/\n$/, '');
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
    if (!inLink) { wrap.dataset.open = info.full; wrap.title = 'Open: ' + info.full; }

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
      node.setAttribute('decoding', 'async');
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

// Safari/WebKit can drop loads that start before a media node reaches the visible preview, so the
// real `src` is assigned only after enhancement has inserted the wrapper.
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
  if (m) { ev.preventDefault(); openLinkTarget(m.dataset.open); }
});

// A link in the preview must never replace the editor page itself (the draft would be reloaded away).
// #fragment links scroll inside the preview; anything else goes through the helper (Rust) so the
// system opens external URLs and local files in the right app.
function openPreviewLink(href) {
  if (!href) return;
  if (/^(javascript|data|vbscript):/i.test(href)) return;
  openLinkTarget(href);
}

/* ---------- Anchor links ----------
   Rust finds the heading (slug + UTF-16 offset) and renders heading ids; the page only looks up
   the returned id and scrolls. If the heading is outside a large document's render window, the
   preview is re-rendered around the heading's offset first. */
let pendingPreviewAnchor = null;

function previewAnchorElement(slug) {
  if (!slug) return null;
  // heading_slug keeps only letters/numbers/hyphens, so the value is safe in an attribute selector.
  return preview.querySelector('[id="' + slug + '"]');
}

function scrollPreviewToElement(el) {
  if (!el) return;
  const paneRect = previewPane.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  previewPane.scrollTop += rect.top - paneRect.top - 12;
}

async function applyPreviewAnchor(anchor) {
  if (!anchor || !anchor.found) return;
  if (!previewVisible()) { pendingPreviewAnchor = anchor; return; }
  let el = previewAnchorElement(anchor.slug);
  if (!el || previewStale) {
    clearTimeout(renderTimer);
    await renderPreview(anchor.offset);
    el = previewAnchorElement(anchor.slug);
  }
  scrollPreviewToElement(el);
}

// Static page without the helper: keep the old DOM slug lookup as a fallback.
const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
function scrollPreviewToAnchorFallback(href) {
  const want = decodeURIComponent(href.slice(1)).toLowerCase();
  const target = Array.from(preview.querySelectorAll('h1,h2,h3,h4,h5,h6')).find((h) => slug(h.textContent) === want || h.id === want);
  scrollPreviewToElement(target);
}

function setMediaContext(dir, on) {
  if (dir === mediaBase && on === mediaOn) return;
  mediaBase = dir; mediaOn = on;
  pendingPreviewAnchor = null;
  previewBlocks = [];       // cached block nodes hold URLs for the old folder
  preview.replaceChildren();
  clearPreviewEdges();
  scheduleRender();
}

/* Preview is parsed by the Rust core. Keeping the parser outside WebKit avoids another large JS
  dependency and keeps unsafe raw HTML out of the document. */
let previewBlocks = [];   // [{ h, nodes }] from the last render, in document order
let previewStale = false;
const previewClient = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2);

function blockNodes(html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  return Array.from(t.content.childNodes);
}

// Replaces only the middle range whose hashes differ. Images/GIFs/videos in unchanged blocks keep
// playing because their DOM nodes are never rebuilt.
function applyPreviewBlocks(blocks) {
  const prev = previewBlocks;
  let start = 0;
  while (start < prev.length && start < blocks.length && prev[start].h === blocks[start].h) start++;
  let oldEnd = prev.length;
  let newEnd = blocks.length;
  while (oldEnd > start && newEnd > start && prev[oldEnd - 1].h === blocks[newEnd - 1].h) {
    oldEnd--;
    newEnd--;
  }

  const anchor = oldEnd < prev.length ? prev[oldEnd].nodes[0] || null : null;
  const frag = document.createDocumentFragment();
  const added = [];
  for (let i = start; i < newEnd; i++) {
    const nodes = blockNodes(blocks[i].html);
    nodes.forEach((n) => frag.appendChild(n));
    added.push({ h: blocks[i].h, nodes });
  }

  for (let i = start; i < oldEnd; i++) prev[i].nodes.forEach((n) => n.remove());
  enhance(frag);                 // wrap code/media before the nodes become visible
  if (anchor) preview.insertBefore(frag, anchor);
  else if (previewEdgeBottom) preview.insertBefore(frag, previewEdgeBottom);
  else preview.appendChild(frag);
  activateMedia(preview);        // start loads only once attached (WebKit drops earlier ones)
  previewBlocks = prev.slice(0, start).concat(added, prev.slice(oldEnd));
  markWideBlocks();
}

/* The quiet "…" markers shown when a large document's preview is windowed around the caret. */
let previewEdgeTop = null, previewEdgeBottom = null;
function previewEdge(which) {
  const edge = document.createElement('div');
  edge.className = 'preview-edge';
  edge.textContent = '…';
  edge.title = which === 'top'
    ? 'Earlier content is not shown while the preview follows the caret'
    : 'Later content is not shown while the preview follows the caret';
  return edge;
}
function setPreviewEdges(top, bottom) {
  if (top && !previewEdgeTop) {
    previewEdgeTop = previewEdge('top');
    preview.prepend(previewEdgeTop);
  } else if (!top && previewEdgeTop) {
    previewEdgeTop.remove();
    previewEdgeTop = null;
  }
  if (bottom && !previewEdgeBottom) {
    previewEdgeBottom = previewEdge('bottom');
    preview.appendChild(previewEdgeBottom);
  } else if (!bottom && previewEdgeBottom) {
    previewEdgeBottom.remove();
    previewEdgeBottom = null;
  }
}
function clearPreviewEdges() {
  previewEdgeTop = null;
  previewEdgeBottom = null;   // the nodes themselves are gone with the pane's content
}

/* Preview-only view: tables and code blocks wider than the centered 68ch column get just enough
   width for their content (capped at the pane), aligned at the start. Measure at the column width
   (temporarily unmarking) so a block can shrink back when the pane grows or its content gets
   shorter. */
function markWideBlocks() {
  if (!preview) return;
  preview.classList.remove('preview-has-wide');
  const blocks = [];
  for (const el of preview.children) {
    if (el.tagName === 'TABLE' || el.classList.contains('codeblock')) blocks.push(el);
  }
  for (const el of blocks) {
    el.classList.remove('preview-wide');
    el.style.removeProperty('--preview-wide-w');
    el.style.removeProperty('--preview-wide-ml');
  }
  if (app.dataset.view !== 'preview' || !blocks.length || previewPane.clientWidth <= 0) return;
  const wide = [];
  for (const el of blocks) {
    const scroller = el.tagName === 'TABLE' ? el : el.querySelector('pre');
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth + 1) continue;
    const naturalWidth = scroller.scrollWidth + Math.max(0, scroller.offsetWidth - scroller.clientWidth);
    wide.push({ el, naturalWidth });
  }
  if (!wide.length) return;
  preview.classList.add('preview-has-wide');
  const padX = parseFloat(getComputedStyle(preview).paddingLeft) || 0;
  const paneRect = previewPane.getBoundingClientRect();
  const paneLeft = paneRect.left + previewPane.clientLeft;
  const paneWidth = previewPane.clientWidth;
  const paneRight = paneLeft + paneWidth;
  const proseRect = preview.getBoundingClientRect();
  const proseLeft = proseRect.left + padX;
  for (const { el, naturalWidth } of wide) {
    const width = Math.min(naturalWidth, paneWidth);
    const marginLeft = proseLeft + width > paneRight + 0.5 ? paneLeft - proseLeft : 0;
    el.style.setProperty('--preview-wide-w', width + 'px');
    el.style.setProperty('--preview-wide-ml', marginLeft + 'px');
    el.classList.add('preview-wide');
  }
}

let wideResizeFrame = 0;
function scheduleMarkWideBlocks() {
  if (wideResizeFrame) return;
  wideResizeFrame = requestAnimationFrame(() => {
    wideResizeFrame = 0;
    markWideBlocks();
  });
}
if (window.ResizeObserver) new ResizeObserver(scheduleMarkWideBlocks).observe(previewPane);
window.addEventListener('resize', scheduleMarkWideBlocks);

let previewSeq = 0;
async function renderPreview(aroundOverride = null) {
  const seq = ++previewSeq;
  try {
    let r;
    if (serverRoot && docSession) {
      // rendered on the helper, from the mirror: no document text crosses the wire. `around`
      // is the caret, so a large document renders the window around it. `rc` is a per-loads
      // render id: the stale map must restart with the page, like /api/render's client does.
      const view = cursorView();
      const around = aroundOverride != null ? aroundOverride : (view ? view.state.selection.main.head : 0);
      r = await api('/api/doc/render', { client: clientId(), rc: previewClient, seq, around }, 20000);
    } else {
      // no session yet (a fresh document opens its session at the first edit) or no helper:
      // render the text directly, exactly like before.
      r = await api('/api/render', { text: ed.view.state.doc.toString(), client: previewClient, seq }, 20000);
    }
    if (seq !== previewSeq || r.stale) return;
    previewStale = false;
    if (!Array.isArray(r.blocks)) {
      preview.innerHTML = r.html || '';
      previewBlocks = [];
      clearPreviewEdges();
      enhance(preview);
      activateMedia(preview);
      markWideBlocks();
      return;
    }
    setPreviewEdges(!!r.moreTop, !!r.moreBottom);
    applyPreviewBlocks(r.blocks);
  } catch (err) {
    if (seq === previewSeq) setStatus(`Preview failed: ${err.message}`, true);
  }
}

function render() {
  if (!previewVisible()) { previewStale = true; return; }
  renderPreview();
}

function previewVisible() {
  return !codeLang && (app.dataset.view === 'split' || app.dataset.view === 'preview');
}

let renderTimer = 0;
function scheduleRender() {
  previewStale = true;
  clearTimeout(renderTimer);
  const size = ed && ed.view ? ed.view.state.doc.length : 0;
  const delay = 70 + Math.round(230 * Math.min(1, size / BIG_LIMIT));
  renderTimer = setTimeout(render, delay);
}
