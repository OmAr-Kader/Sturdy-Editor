(() => {
  'use strict';

  /* ---------- Elements & storage ---------- */
  const $ = (s) => document.querySelector(s);
  const app = $('#app');
  const editor = $('#editor');
  const hl = $('#hl');
  const extEl = document.querySelector('.file .ext');
  const saveBtn = $('#btnSave');
  const hintEl = document.querySelector('.status .hint');
  const MD_HINT = hintEl.innerHTML;
  const preview = $('#preview');
  const previewPane = $('#previewPane');
  const nameInput = $('#docName');
  const statsEl = $('#stats');
  const savedEl = $('#saved');
  const fenceSelect = $('#fence');
  const dropEl = $('#drop');
  const dlin = $('#dlin');
  const cmpPane = $('#comparePane');
  const cmpEl = $('#cmp');
  const cmpLabel = $('#cmpLabel');
  const cmpCopy = $('#cmpCopy');

  // MD Editor.app opens every tab as /?tab=<id>. Draft, name, view and link are then kept per tab, so
  // two tabs never overwrite each other's cache. Without ?tab (plain browser) the keys are unchanged.
  const TAB = (new URLSearchParams(location.search).get('tab') || '').replace(/[^\w-]/g, '');
  const tk = (k) => (TAB ? `${k}.${TAB}` : k);
  const KEYS = { doc: tk('mdEditor.doc'), name: tk('mdEditor.name'), theme: 'mdEditor.theme', view: tk('mdEditor.view'), link: tk('mdEditor.link'), dirty: tk('mdEditor.dirty'), docOf: tk('mdEditor.docOf'), ext: tk('mdEditor.ext') };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
  };

  const FENCE = '`'.repeat(3);

  /* ---------- File types ----------
     Markdown files get the editor + preview. Every other file whose language Prism already knows
     (the same ones the code fences support) opens as a plain, colored code editor with just Edit | Compare
     (no Split / Preview). Keep this list in step with `EXTS` in src/paths.rs and the document types in
     MDEditor/Info.plist. */
  const MD_EXTS = ['md', 'markdown', 'mdown', 'txt'];
  const CODE_EXTS = {
    py: 'python', pyw: 'python', c: 'c', h: 'c', go: 'go', jsx: 'jsx', tsx: 'tsx',
    kt: 'kotlin', kts: 'kotlin', swift: 'swift', rs: 'rust', java: 'java', dart: 'dart',
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript',
    json: 'json', jsonc: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
    sh: 'bash', bash: 'bash', zsh: 'bash', sql: 'sql', css: 'css',
    html: 'markup', htm: 'markup', xhtml: 'markup', xml: 'markup', svg: 'markup',
    diff: 'diff', patch: 'diff',
  };
  const extOf = (name) => { const m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };
  const isKnownExt = (e) => MD_EXTS.includes(e) || e in CODE_EXTS;
  let docExt = 'md';                    // extension of the document being edited (new documents are .md)
  let codeLang = null;                  // Prism language when docExt is a code type, otherwise null (Markdown mode)

  /* ---------- Markdown + Prism ---------- */
  // Fence tags people actually type -> Prism grammar names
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

  // Prism is the expensive part of highlighting; unchanged fences are looked up, not re-tokenized.
  const hlCache = sizedCache(400, 1000000);
  function prismHtml(code, lang, grammar) {
    const key = lang + '\u0000' + code;
    const hit = hlCache.get(key);
    return hit !== undefined ? hit : hlCache.set(key, Prism.highlight(code, grammar, lang));
  }

  function enhanceCodeBlocks(root) {
    root.querySelectorAll('pre > code').forEach((code) => {
      const pre = code.parentElement;
      const match = /(?:^|\s)language-([^\s]+)/.exec(code.className);
      const raw = match ? match[1].toLowerCase() : '';
      const lang = ALIASES[raw] || raw;
      const grammar = Prism.languages[lang];
      const source = code.textContent.replace(/\n$/, '');

      if (grammar) {
        code.innerHTML = prismHtml(source, lang, grammar);
        code.className = 'language-' + lang;
        pre.className = 'language-' + lang;
      } else {
        code.textContent = source;
      }

      const wrap = document.createElement('div');
      wrap.className = 'codeblock';
      wrap.dataset.lang = grammar ? lang : 'text';

      const head = document.createElement('div');
      head.className = 'codehead';
      head.innerHTML =
        '<span class="lang"><span class="dot"></span>' +
        escapeHtml(LABELS[lang] || raw || 'text') +
        '</span><button type="button" class="copy" aria-label="Copy code">Copy</button>';

      pre.replaceWith(wrap);
      wrap.append(head, pre);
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
    const m = t.closest('[data-open]');
    if (m) window.open(m.dataset.open, '_blank', 'noopener');
  });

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
    if (!codeLang) {
      renderPreview(editor.value);
      activateMedia(preview);
    }
    paintEditor();
    updateStats();
  }

  let renderTimer = 0;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 70);
  }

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
  editor.addEventListener('scroll', syncHlScroll);

  /* ---------- Copy buttons ---------- */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    ta.remove();
  }
  preview.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy');
    if (!btn) return;
    const code = btn.closest('.codeblock').querySelector('code');
    copyText(code.textContent).then(() => {
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
    });
  });

  /* ---------- Stats & autosave ---------- */
  let statsSeq = 0, statsCtl = null;
  function paintStats(words, chars, lines) {
    statsEl.textContent = `${words.toLocaleString()} words · ${chars.toLocaleString()} chars · ${lines.toLocaleString()} lines`;
  }
  function localStats(text) {
    return {
      words: text.trim() ? text.trim().split(/\s+/).length : 0,
      chars: text.length,
      lines: text ? text.split('\n').length : 0,
    };
  }
  async function updateStats() {
    const text = editor.value;
    if (!serverRoot) {
      const s = localStats(text);
      paintStats(s.words, s.chars, s.lines);
      return;
    }
    const seq = ++statsSeq;
    if (statsCtl) statsCtl.abort();
    const ctl = statsCtl = new AbortController();
    try {
      const r = await api('/api/stats', { text }, 5000, ctl);
      if (seq === statsSeq) paintStats(r.words, r.chars, r.lines);
    } catch (err) {
      // A transient helper failure must never blank the status line; count locally for this tick.
      if (seq === statsSeq) {
        const s = localStats(text);
        paintStats(s.words, s.chars, s.lines);
      }
    } finally {
      if (statsCtl === ctl) statsCtl = null;
    }
  }

  let saveTimer = 0;
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const ok = store.set(KEYS.doc, editor.value) && store.set(KEYS.name, nameInput.value) && store.set(KEYS.docOf, linkId());
      histSave();
      cacheMsg = ok ? 'cached ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'cache unavailable';
      renderStatus();
    }, 400);
  }

  editor.addEventListener('input', () => {
    paintEditor(); scheduleRender(); scheduleSave();
    if (app.dataset.view === 'compare') scheduleDiff();
    // Unsaved = differs from the file on disk (baseline); without a known disk copy any edit counts
    const d = link && baseline !== null ? lfText(editor.value) !== baseline : true;
    if (d !== dirty) { dirty = d; showLink(); }
  });
  const fitName = () => { nameInput.style.width = Math.max(6, nameInput.value.length + 1) + 'ch'; };
  // WebKit on macOS ignores the autocapitalize attribute (iOS-only), so do sentence-case by hand.
  // Registered before the handler below so the corrected value is what gets saved/compared.
  nameInput.addEventListener('input', (e) => {
    if (e.inputType !== 'insertText' || !/^\p{Ll}$/u.test(e.data || '')) return;
    const pos = nameInput.selectionStart;
    if (pos === null || pos !== nameInput.selectionEnd) return;
    const before = nameInput.value.slice(0, pos - 1);
    if (before === '' || /[.!?]\s+$/.test(before)) {
      nameInput.setRangeText(e.data.toLocaleUpperCase(), pos - 1, pos, 'end');
    }
  });
  nameInput.addEventListener('input', () => {
    fitName();
    updateTitle();
    scheduleSave();
    // only a real rename unlinks (browsers can fire a spurious input event when restoring a reloaded page)
    if (link && nameInput.value !== stripExt(link.name)) {
      link = null;
      showLink();
      setStatus('Renamed — the next Save asks where to put the file');
    }
  });

  /* ---------- Editing helpers ---------- */
  // Uses execCommand so the browser's native undo stack keeps working.
  function replaceRange(start, end, text, selStart, selEnd) {
    editor.focus();
    editor.setSelectionRange(start, end);
    let ok = false;
    try { ok = document.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (!ok) {
      editor.setRangeText(text, start, end, 'end');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
    editor.setSelectionRange(selStart, selEnd);
  }

  function wrapSelection(before, after, placeholder) {
    const s = editor.selectionStart, e = editor.selectionEnd;
    const sel = editor.value.slice(s, e) || placeholder;
    const text = before + sel + after;
    replaceRange(s, e, text, s + before.length, s + before.length + sel.length);
  }

  function insertLink() {
    const s = editor.selectionStart, e = editor.selectionEnd;
    const sel = editor.value.slice(s, e) || 'link text';
    const text = `[${sel}](url)`;
    const urlStart = s + sel.length + 3;
    replaceRange(s, e, text, urlStart, urlStart + 3);
  }

  function insertFence(lang) {
    const value = editor.value;
    const s = editor.selectionStart, e = editor.selectionEnd;
    const sel = value.slice(s, e);
    const atLineStart = s === 0 || value[s - 1] === '\n';
    const lead = atLineStart ? '' : '\n';
    const tag = lang === 'plain' ? '' : lang;
    const open = `${lead}${FENCE}${tag}\n`;
    const close = `\n${FENCE}\n`;
    const text = open + sel + close;
    const caret = s + open.length;
    replaceRange(s, e, text, caret, caret + sel.length);
  }

  function lineBounds(value, s, e) {
    const start = value.lastIndexOf('\n', s - 1) + 1;
    let end = value.indexOf('\n', e);
    if (end === -1) end = value.length;
    // If selection ends right after a newline, don't include the next line
    if (e > s && value[e - 1] === '\n') end = e - 1;
    return [start, end];
  }

  function indentSelection(outdent) {
    const value = editor.value;
    const s = editor.selectionStart, e = editor.selectionEnd;
    const multi = value.slice(s, e).includes('\n');

    if (!outdent && !multi) {
      replaceRange(s, e, '  ', s + 2, s + 2);
      return;
    }
    const [start, end] = lineBounds(value, s, e);
    const lines = value.slice(start, end).split('\n');
    let firstDelta = 0, total = 0;
    const out = lines.map((line, i) => {
      if (!outdent) {
        if (i === 0) firstDelta = 2;
        total += 2;
        return '  ' + line;
      }
      const m = /^( {1,2}|\t)/.exec(line);
      const remove = m ? m[0].length : 0;
      if (i === 0) firstDelta = -remove;
      total -= remove;
      return line.slice(remove);
    });
    replaceRange(start, end, out.join('\n'),
      Math.max(start, s + firstDelta), e + total);
  }

  function insideFence(value, pos) {
    const before = value.slice(0, pos);
    const fences = before.match(/^ {0,3}(`{3,}|~{3,})/gm);
    return !!fences && fences.length % 2 === 1;
  }

  function continueList(ev) {
    if (editor.selectionStart !== editor.selectionEnd) return false;
    const value = editor.value;
    const pos = editor.selectionStart;
    if (insideFence(value, pos)) return false;

    const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
    let lineEnd = value.indexOf('\n', pos);
    if (lineEnd === -1) lineEnd = value.length;
    if (pos !== lineEnd) return false; // only when the caret is at the end of the line

    const line = value.slice(lineStart, lineEnd);
    const m = /^(\s*)([-*+]|\d+[.)])\s(\[[ xX]\]\s)?/.exec(line);
    if (!m) return false;

    ev.preventDefault();
    const [whole, indent, marker, task] = m;
    // Empty item: end the list
    if (line.length === whole.length) {
      replaceRange(lineStart, lineEnd, '', lineStart, lineStart);
      return true;
    }
    let next = marker;
    const num = /^(\d+)([.)])$/.exec(marker);
    if (num) next = (parseInt(num[1], 10) + 1) + num[2];
    const text = '\n' + indent + next + ' ' + (task ? '[ ] ' : '');
    replaceRange(pos, pos, text, pos + text.length, pos + text.length);
    return true;
  }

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
    undoStack = []; redoStack = []; histChars = 0; histLastAt = 0; histPrev = editor.value;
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
    const view = editor.clientHeight;
    if (top < editor.scrollTop + h) editor.scrollTop = Math.max(0, top - view / 3);
    else if (top + h * 2 > editor.scrollTop + view) editor.scrollTop = top - view * 2 / 3;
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

  editor.addEventListener('keydown', (ev) => {
    const mod = ev.ctrlKey || ev.metaKey;

    if (mod && !ev.altKey) {
      const k = ev.key.toLowerCase();
      if (k === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); return; }
      if (k === 'y' && !ev.metaKey) { ev.preventDefault(); redo(); return; }
    }

    if (mod && !ev.altKey && !codeLang) {
      const k = ev.key.toLowerCase();
      if (k === 'b') { ev.preventDefault(); wrapSelection('**', '**', 'bold'); return; }
      if (k === 'i') { ev.preventDefault(); wrapSelection('*', '*', 'italic'); return; }
      if (k === 'e') { ev.preventDefault(); wrapSelection('`', '`', 'code'); return; }
      if (k === 'k') { ev.preventDefault(); insertLink(); return; }
    }
    if (ev.key === 'Tab' && !mod && !ev.altKey) {
      ev.preventDefault();
      indentSelection(ev.shiftKey);
      return;
    }
    if (ev.key === 'Enter' && !mod && !ev.shiftKey && !ev.altKey && !ev.isComposing && !codeLang) {
      continueList(ev);
    }
  });

  fenceSelect.addEventListener('change', () => {
    if (fenceSelect.value) insertFence(fenceSelect.value);
    fenceSelect.value = '';
  });

  /* ---------- File actions ---------- */
  function safeName() {
    return stripExt(nameInput.value.trim() || 'untitled').replace(/[\\/:*?"<>|]+/g, '-');
  }

  function download(filename, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------- Linking to a real file on disk ----------
     Two ways to overwrite the file you opened:
       1. Browser file access (Chrome / Edge / Brave / Opera) - the browser hands us a handle.
       2. The md-editor server (any browser) - a tiny local server finds the file and writes it.
     If neither is available Save downloads a copy, and the chip says so. */
  const canFS = 'showOpenFilePicker' in window && 'showSaveFilePicker' in window;
  const PICKER_ID = 'md-editor'; // lets the browser reopen the last folder
  const MD_TYPES = [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdown'], 'text/plain': ['.txt'] } }];
  const pickerTypes = () => (codeLang ? [{ description: 'Source file', accept: { 'text/plain': ['.' + docExt] } }] : MD_TYPES);
  const chipEl = $('#link');

  let link = null;        // { kind: 'fs', handle, name } | { kind: 'server', path, name }
  let serverRoot = null;  // set when the md-editor server answers
  let dirty = false;      // edited since last save/open
  let dialogOpen = false; // an OS file dialog is already showing; ignore further clicks
  let crlf = false;       // opened file used Windows line endings; keep them on save
  let fileMsg = '', cacheMsg = '', fileErr = false;

  const stripExt = (n) => (isKnownExt(extOf(n)) ? n.replace(/\.[A-Za-z0-9]+$/, '') : n);
  const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const baseName = (p) => p.split(/[\\/]/).pop();
  const isAbs = (p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
  const fullPath = (p) => (isAbs(p) || !serverRoot ? p : serverRoot.replace(/[\\/]$/, '') + '/' + p);

  function renderStatus() {
    savedEl.textContent = [fileMsg, cacheMsg].filter(Boolean).join(' · ');
    savedEl.classList.toggle('err', fileErr);
  }
  function setStatus(msg, isErr = false) { fileMsg = msg; fileErr = isErr; renderStatus(); }

  function syncMedia() {
    const full = link && link.kind === 'server' ? fullPath(link.path) : '';
    // unlinked document: the folder of the document is unknown, so relative paths fall back to the server's root folder
    const dir = full && isAbs(full) ? full.replace(/[\\/][^\\/]*$/, '') || '/' : (serverRoot && isAbs(serverRoot) ? serverRoot : '');
    setMediaContext(dir, !!serverRoot && /^(https?|mdeditor):$/.test(location.protocol));
  }

  function updateTitle() {
    const n = link ? link.name : (nameInput.value.trim() || 'untitled') + '.' + docExt;
    document.title = (dirty ? '• ' : '') + n;
  }

  function showLink() {
    if (!link) { baseline = null; baselineMtime = null; }
    syncMedia();
    updateTitle();
    persistLink();
    refreshView();
    if (link) {
      chipEl.className = 'link on' + (dirty ? ' dirty' : '');
      chipEl.textContent = (dirty ? 'Unsaved · ' : 'Linked · ') + link.name;
      chipEl.title = link.kind === 'server' ? `Save overwrites ${fullPath(link.path)}` : 'Save overwrites this file (browser file access)';
    } else {
      chipEl.className = 'link off';
      chipEl.textContent = 'Not linked';
      chipEl.title = canFS
        ? 'Save will ask where to save. Drop a file (or open it from MD Editor.app) to overwrite it in place.'
        : serverRoot
          ? 'Drop a file from inside ' + serverRoot + ' to overwrite it. Save as… picks a path.'
          : 'This browser cannot overwrite files. Save downloads a copy. Use Chrome/Edge, or run: md-editor';
    }
  }


  /* ---------- Remember the link across reload / close ----------
     Server links are plain paths (localStorage). Browser file handles can't be JSON-ified,
     so they go into IndexedDB, which can store them directly. */
  const HANDLE_DB = 'mdEditor', HANDLE_STORE = 'handles', HANDLE_KEY = 'link';
  function idb(mode, fn) {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open(HANDLE_DB, 1); } catch (e) { resolve(null); return; }
      req.onupgradeneeded = () => req.result.createObjectStore(HANDLE_STORE);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(HANDLE_STORE, mode);
          const r = fn(tx.objectStore(HANDLE_STORE));
          tx.oncomplete = () => { db.close(); resolve(r && 'result' in r ? r.result : null); };
          tx.onerror = tx.onabort = () => { db.close(); resolve(null); };
        } catch (e) { db.close(); resolve(null); }
      };
    });
  }
  let persistedLink = undefined, persistReady = false;
  // Identity of a link = its FULL path (server) or the browser's file handle (fs). Never a bare file name.
  const linkId = () => (!link ? '' : link.kind === 'server' ? 'server:' + fullPath(link.path) : 'fs:' + link.name);
  function persistLink() {
    if (!persistReady) return;
    store.set(KEYS.dirty, dirty ? '1' : '0');
    if (link === persistedLink) return;
    persistedLink = link;
    if (!link) { store.set(KEYS.link, ''); idb('readwrite', (o) => o.delete(HANDLE_KEY)); scheduleSave(); return; }
    if (link.kind === 'server') {
      const full = fullPath(link.path);           // absolute, so a different start folder can never change what it points to
      store.set(KEYS.link, isAbs(full) ? JSON.stringify({ kind: 'server', path: full, name: link.name }) : '');
      idb('readwrite', (o) => o.delete(HANDLE_KEY));
    } else {
      store.set(KEYS.link, JSON.stringify({ kind: 'fs', name: link.name }));
      idb('readwrite', (o) => { o.delete(HANDLE_KEY); o.put(link.handle, HANDLE_KEY); });
    }
    scheduleSave();                               // keep the cached text and its link in step
  }
  async function restoreLink() {
    let meta = null;
    try { meta = JSON.parse(store.get(KEYS.link) || 'null'); } catch (e) { meta = null; }
    if (meta && meta.kind === 'server' && meta.path && isAbs(meta.path)) {
      link = { kind: 'server', path: meta.path, name: baseName(meta.path) };
    } else if (meta && meta.kind === 'fs') {
      const handle = await idb('readonly', (o) => o.get(HANDLE_KEY));
      if (handle && handle.name === meta.name) link = { kind: 'fs', handle, name: handle.name };
    }
    // The cached text must belong to exactly this link, otherwise Save could overwrite the wrong file.
    if (link && store.get(KEYS.docOf) !== linkId()) link = null;
    dirty = link ? store.get(KEYS.dirty) === '1' : false;
    persistedLink = link;
    persistReady = true;
    showLink();
  }

  async function api(url, body, timeoutMs = 0, outerCtl = null) {
    const ctl = outerCtl || (timeoutMs ? new AbortController() : null);
    const timer = ctl && timeoutMs ? setTimeout(() => ctl.abort(), timeoutMs) : 0;
    try {
      const res = await fetch(url, Object.assign(
        body
          ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MD-Editor': '1' }, body: JSON.stringify(body) }
          : { method: 'GET' },
        ctl ? { signal: ctl.signal } : {}
      ));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { const err = new Error(data.error || res.statusText); err.status = res.status; err.data = data; throw err; }
      return data;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('The server took too long to answer');
      throw err;
    } finally { clearTimeout(timer); }
  }

  const diag = { err: '', foundUrl: '', shown: false };

  async function detectServer() {
    diag.err = '';
    if (/^(https?|mdeditor):$/.test(location.protocol)) {
      try { serverRoot = (await api('/api/ping')).root; } catch (e) { serverRoot = null; diag.err = e.message || String(e); }
    } else {
      // opened straight from disk (no server behind the page)
      serverRoot = null;
    }
    updateStats();   // switch from the boot-time local count to the helper once it is known
    // a restored server link must still point at a readable file (server restart / moved file)
    if (link && link.kind === 'server' && serverRoot) {
      try { await api('/api/read', { path: link.path }, 8000); }
      catch (e) {
        if (e.data && e.data.outside) { const lp = link.path; showLink(); askAllow(lp, async () => {}); return; }
        if (e.status) { link = null; dirty = false; setStatus(`Previous link was dropped: ${e.message}`, true); }
      }
    }
    showLink();
    if (!link && !canFS && !serverRoot) openDiag(true);
  }

  /* ---------- "Why isn't it linked?" panel ---------- */
  const diagEl = $('#diag');
  function diagReport() {
    const rows = [
      ['Page address', location.protocol === 'file:' ? location.href : location.origin],
      ['Secure context', window.isSecureContext ? 'yes' : 'no'],
      ['Browser file access', canFS ? 'available' : 'not available'],
      ['md-editor server', serverRoot ? `running (root ${serverRoot})` : diag.foundUrl ? `running at ${diag.foundUrl} (this page was not opened from it)` : `not reachable${diag.err ? ': ' + diag.err : ''}`],
      ['Linked file', link ? link.name : 'none'],
    ];
    let verdict;
    if (link) verdict = `All good: Save overwrites ${link.name}.`;
    else if (canFS || serverRoot) verdict = 'Ready. Drop a file onto the page, or open it from MD Editor.app, to link it.';
    else if (diag.foundUrl) verdict = `The md-editor server is running, but you opened index.html directly from disk. Open ${diag.foundUrl} instead.`;
    else if (location.protocol === 'file:') verdict = 'You opened index.html directly and this browser blocks file access for it. Start md-editor and open http://localhost:5173.';
    else if (!window.isSecureContext) verdict = 'This address is not a secure context, so the browser hides file access. Use http://localhost:<port>, not an IP address or machine name.';
    else if (diag.err) verdict = `The page could not use the md-editor server: ${diag.err}`;
    else verdict = 'The server did not answer. Check that md-editor is still running and that you opened the URL it printed.';
    return { rows, verdict };
  }

  function openDiag(auto = false) {
    if (auto) { if (diag.shown) return; diag.shown = true; }
    const { rows, verdict } = diagReport();
    diagEl.replaceChildren();
    const h = document.createElement('h2'); h.textContent = 'File link status';
    const p = document.createElement('p'); p.className = 'verdict'; p.textContent = verdict;
    const dl = document.createElement('dl');
    rows.forEach(([k, v]) => {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      dl.append(dt, dd);
    });
    const bar = document.createElement('div'); bar.className = 'diag-actions';
    if (diag.foundUrl && !serverRoot) {
      const go = document.createElement('a'); go.href = diag.foundUrl; go.className = 'btn-primary'; go.textContent = 'Open the server version';
      bar.append(go);
    }
    const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = 'Copy report';
    copy.addEventListener('click', () => copyText(rows.map((r) => r.join(': ')).join('\n') + '\n' + verdict).then(() => { copy.textContent = 'Copied'; }));
    const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Close';
    close.addEventListener('click', () => { diagEl.hidden = true; });
    bar.append(copy, close);
    diagEl.append(h, p, dl, bar);
    diagEl.hidden = false;
  }
  chipEl.addEventListener('click', () => openDiag(false));
  chipEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDiag(false); } });

  const withEol = (text) => (crlf ? text.replace(/\n/g, '\r\n') : text);

  async function ensureWritable(handle) {
    if (!handle.queryPermission) return true;
    let state = await handle.queryPermission({ mode: 'readwrite' });
    if (state !== 'granted') state = await handle.requestPermission({ mode: 'readwrite' });
    return state === 'granted';
  }

  function markSaved() {
    dirty = lfText(editor.value) !== baseline;   // text typed during the save stays Unsaved
    showLink();
    const where = link ? (link.kind === 'server' ? fullPath(link.path) : link.name) : '';
    setStatus(`Saved to ${where} at ${clock()}`);
  }

  async function writeLinked(text) {
    if (link.kind === 'fs') {
      if (!(await ensureWritable(link.handle))) {
        throw new Error('Write permission was not granted. Click Save again and choose Allow.');
      }
      const writable = await link.handle.createWritable();
      await writable.write(text);
      await writable.close();
      // never claim "Saved" unless the file on disk really has the text
      const back = await (await link.handle.getFile()).text();
      if (back !== text) throw new Error('Verification failed: the file on disk does not match the editor. Nothing was reported as saved.');
    } else {
      let data = null;
      try { data = await api('/api/save', { path: link.path, content: text }); }
      catch (err) {
        if (err.data && err.data.outside) { askAllow(link.path, () => writeLinked(text)); return; }
        throw err;
      }
      setBaseline(lfText(text), data.mtime || null);
      markSaved();
      return;
    }
    setBaseline(lfText(text));
    markSaved();
  }

  async function saveAsFS(text) {
    const handle = await window.showSaveFilePicker({ id: PICKER_ID, suggestedName: safeName() + '.' + docExt, types: pickerTypes() });
    const writable = await handle.createWritable();
    await writable.write(text);
    await writable.close();
    link = { kind: 'fs', handle, name: handle.name };
    setDocExt(extOf(handle.name)); render();
    nameInput.value = stripExt(handle.name);
    fitName();
    store.set(KEYS.name, nameInput.value);
    setBaseline(lfText(text));
    markSaved();
  }

  async function saveAsServer(text) {
    let wanted, overwrite = false;
    if (dialogOpen) return;
    dialogOpen = true;
    try {
      const r = await api('/api/picksave', { name: safeName() + '.' + docExt, ext: docExt });
      if (r.cancelled) return;
      wanted = r.path;
      overwrite = !r.appended;   // the OS panel already asked about overwriting this exact name
    } catch (err) {
      if (err.status === 409) return;
      if (!(err.data && err.data.nopicker)) throw err;
      wanted = prompt(`Save to (path relative to ${serverRoot}):`, safeName() + '.' + docExt);   // no OS dialog available
      if (!wanted) return;
    } finally { dialogOpen = false; }
    let data;
    try {
      data = await api('/api/saveas', { path: wanted, content: text, overwrite });
    } catch (err) {
      if (err.status !== 409) throw err;
      if (!confirm(`${err.data.path} already exists. Overwrite it?`)) return;
      data = await api('/api/saveas', { path: wanted, content: text, overwrite: true });
    }
    link = { kind: 'server', path: data.path, name: baseName(data.path) };
    setDocExt(extOf(link.name)); render();
    nameInput.value = stripExt(link.name);
    fitName();
    store.set(KEYS.name, nameInput.value);
    setBaseline(lfText(text), data.mtime || null);
    markSaved();
  }

  async function saveMd(saveAs = false) {
    const text = withEol(editor.value);
    try {
      if (link && !saveAs) return await writeLinked(text);
      if (canFS) return await saveAsFS(text);
      if (serverRoot) return await saveAsServer(text);
    } catch (err) {
      if (err && err.name === 'AbortError') return; // picker closed
      console.error('Save failed:', err);
      setStatus(`Could not save: ${err.message || err}`, true);
      return; // never fall back to a silent download after a real error
    }
    download(safeName() + '.' + docExt, text, codeLang ? 'text/plain;charset=utf-8' : 'text/markdown;charset=utf-8');
    setStatus(
      'Not linked to a file, so a copy was downloaded. Click the "Not linked" chip to see how to enable Save in place.',
      true
    );
    openDiag(false);
  }

  const EXPORT_CSS = `
:root{color-scheme:light}
body{margin:0;background:#fff;color:#1b2230}
.prose{max-width:74ch;margin:0 auto;padding:40px 24px 80px;font:17px/1.75 Charter,"Iowan Old Style","Palatino Linotype",Georgia,serif;overflow-wrap:anywhere}
.prose h1,.prose h2,.prose h3,.prose h4{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.25;margin:1.8em 0 .6em}
.prose h1{font-size:2em}.prose h2{font-size:1.45em;padding-bottom:.3em;border-bottom:1px solid #dde1e8}.prose h3{font-size:1.15em}
.prose p,.prose ul,.prose ol,.prose blockquote,.prose table,.codeblock{margin:0 0 1.1em}
.prose ul,.prose ol{padding-left:1.5em}
.prose a{color:#1f5fd6}.prose img{max-width:100%}
.prose blockquote{padding:.1em 1.1em;color:#667085;border-left:3px solid #1f5fd6}
.prose table{border-collapse:collapse;display:block;overflow-x:auto;font:15px/1.5 system-ui,sans-serif}
.prose th,.prose td{border:1px solid #dde1e8;padding:7px 12px;text-align:left}.prose th{background:#eceff5}
.prose :not(pre)>code{font:.86em ui-monospace,"SF Mono",Menlo,Consolas,monospace;background:#eceff5;padding:.14em .4em;border-radius:5px}
.codeblock{border:1px solid #dde1e8;border-radius:10px;overflow:hidden;background:#f3f5f9;font-family:system-ui,sans-serif}
.codehead{padding:5px 12px;background:#e9edf4;border-bottom:1px solid #dde1e8;font:12px ui-monospace,Menlo,Consolas,monospace;color:#667085}
.codeblock pre{margin:0;padding:14px 16px;overflow-x:auto;font:13.5px/1.65 ui-monospace,"SF Mono",Menlo,Consolas,monospace;tab-size:2}
.codeblock pre code{font:inherit;background:none;padding:0}
.token.comment,.token.prolog,.token.doctype,.token.cdata{color:#7a8497;font-style:italic}
.token.punctuation{color:#5b6577}
.token.property,.token.tag,.token.constant,.token.symbol{color:#0a7c7c}
.token.boolean,.token.number{color:#b35900}
.token.selector,.token.attr-name,.token.string,.token.char,.token.builtin,.token.inserted{color:#1a7f37}
.token.operator,.token.entity,.token.url{color:#3b6ea5}
.token.atrule,.token.attr-value,.token.keyword{color:#8250df}
.token.function,.token.class-name{color:#0b61c4}
.token.regex,.token.important,.token.variable,.token.deleted{color:#c4302b}
.token.macro,.token.attribute,.token.annotation,.token.lifetime-annotation,.token.label{color:#946a00}
.token.important,.token.bold{font-weight:700}`;

  let exportFrame = null;
  function exportBodyHtml() {
    const clone = preview.cloneNode(true);
    clone.querySelectorAll('.copy').forEach((b) => b.remove());
    // players back to plain elements with the source paths exactly as written in the Markdown
    clone.querySelectorAll('.media').forEach((w) => {
      const kind = w.dataset.kind;
      const el = document.createElement(kind === 'video' ? 'video' : 'img');
      el.setAttribute('src', w.dataset.orig);
      if (kind === 'video') el.controls = true; else el.alt = w.dataset.alt || '';
      w.replaceWith(el);
    });
    return clone.innerHTML;
  }

  // Server-backed export assembles the document in Rust and downloads it directly from the
  // response. The page never creates the final HTML string, a Blob, or an object URL.
  function submitExport(bodyHtml) {
    if (!exportFrame) {
      exportFrame = document.createElement('iframe');
      exportFrame.name = 'md-editor-export';
      exportFrame.hidden = true;
      document.body.appendChild(exportFrame);
    }
    const form = document.createElement('form');
    form.method = 'post';
    form.action = '/api/export';
    form.target = exportFrame.name;
    form.hidden = true;
    const add = (name, value) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    };
    add('title', safeName());
    add('filename', safeName() + '.html');
    add('body', bodyHtml);
    document.body.appendChild(form);
    form.submit();
    form.remove();
  }

  function exportHtml() {
    const bodyHtml = exportBodyHtml();
    if (serverRoot) return submitExport(bodyHtml);
    const title = escapeHtml(safeName());
    const doc =
      '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      `<title>${title}</title>\n<style>${EXPORT_CSS}</style>\n</head>\n<body>\n` +
      `<article class="prose">\n${bodyHtml}\n</article>\n</body>\n</html>\n`;
    download(safeName() + '.html', doc, 'text/html;charset=utf-8');
  }

  const lfText = (t) => t.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  // Small helper for the floating panel (shared with the status panel)
  function panel(title, lines, buttons) {
    diagEl.replaceChildren();
    const h = document.createElement('h2'); h.textContent = title;
    diagEl.append(h);
    lines.forEach((t) => { const p = document.createElement('p'); p.className = 'verdict'; p.textContent = t; diagEl.append(p); });
    const bar = document.createElement('div'); bar.className = 'diag-actions';
    buttons.forEach(([label, fn, primary]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
      if (primary) b.className = 'btn-primary';
      b.addEventListener('click', fn);
      bar.append(b);
    });
    diagEl.append(bar);
    diagEl.hidden = false;
    return bar;
  }
  const closePanel = () => { diagEl.hidden = true; };

  // Switches between Markdown mode (editor + preview) and code mode (editor only) by file extension.
  // Does not repaint: callers run render() afterwards.
  function setDocExt(ext) {
    docExt = isKnownExt(ext) ? ext : 'md';
    codeLang = CODE_EXTS[docExt] || null;
    app.dataset.mode = codeLang ? 'code' : 'md';
    extEl.textContent = '.' + docExt;
    saveBtn.textContent = codeLang ? 'Save' : 'Save .md';
    editor.placeholder = codeLang ? '' : 'Write Markdown here…';
    editor.setAttribute('aria-label', codeLang ? 'Source code' : 'Markdown source');
    hintEl.innerHTML = codeLang
      ? 'Ctrl/Cmd: <b>S</b> save · <b>Shift+S</b> save as · Tab indents'
      : MD_HINT;
    store.set(KEYS.ext, docExt);
    updateTitle();
    wanted = store.get(viewKey()) || '';
    refreshView();
  }

  // One place that puts a document into the editor and links it to its file (when known).
  function applyDocument(original, fileName, newLink, mtime = null) {
    link = newLink;
    baseline = newLink ? lfText(original) : null;   // before setDocExt: refreshView() may enter Compare
    baselineMtime = mtime;
    setDocExt(extOf(fileName));
    crlf = /\r\n/.test(original);
    dirty = false;
    editor.value = original.replace(/^\uFEFF/, '');
    histReset();
    nameInput.value = stripExt(fileName);
    fitName();
    editor.scrollTop = 0;
    render();
    scheduleSave();
    showLink();
    if (newLink) {
      closePanel();
      setStatus(`Linked to ${newLink.kind === 'server' ? fullPath(newLink.path) : newLink.name} — Save overwrites it`);
    }
    // Already in Compare: refreshView() sees no view change, so repaint against the new baseline here
    if (app.dataset.view === 'compare') scheduleDiff(0);
  }

  /* In-page folder browser (fallback when the OS has no file dialog we can call) */
  async function browseFiles(onFile, dir = '') {
    try {
      const r = await api('/api/ls', { dir }, 8000);
      const bar = panel('Choose a file', [`Folder: ${r.dir || r.root}`], [['Close', closePanel]]);
      const list = document.createElement('div');
      list.className = 'filelist';
      const add = (label, fn) => {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.addEventListener('click', fn); list.append(b);
      };
      if (r.parent !== null) add('↑  Up', () => browseFiles(onFile, r.parent));
      r.entries.forEach((en) => {
        const full = r.dir ? `${r.dir}/${en.name}` : en.name;
        if (en.type === 'dir') add(`${en.name}/`, () => browseFiles(onFile, full));
        else add(en.name, () => onFile(full));
      });
      if (!r.entries.length) { const p = document.createElement('p'); p.textContent = 'No folders or Markdown files here.'; list.append(p); }
      diagEl.insertBefore(list, bar);
    } catch (err) { setStatus(`Could not list folder: ${err.message}`, true); }
  }

  // Link the document already in the editor to a file chosen by the user (no content change)
  async function linkExisting(p, original) {
    try {
      const r = await api('/api/read', { path: p }, 8000);
      if (lfText(r.content) !== lfText(original) &&
          !confirm(`${r.path} has different content than the file you opened.\nLink it anyway? Save will overwrite it.`)) return;
      link = { kind: 'server', path: r.path, name: r.name };
      baseline = lfText(r.content);
      baselineMtime = r.mtime || null;
      dirty = lfText(editor.value) !== baseline;
      closePanel();
      showLink();
      setStatus(`Linked to ${r.path} — Save overwrites it`);
    } catch (err) { setStatus(`Could not link: ${err.message}`, true); }
  }

  async function pickAndLink(original) {
    if (dialogOpen) return;
    dialogOpen = true;
    try {
      const r = await api('/api/pick', {});
      if (r.cancelled) { setStatus('Not linked — Save will ask where to put the file'); return; }
      await linkExisting(r.path, original);
    } catch (err) {
      if (err.data && err.data.nopicker) browseFiles((p) => linkExisting(p, original));
      else if (err.status !== 409) setStatus(`Could not open the file dialog: ${err.message}`, true);
    } finally { dialogOpen = false; }
  }

  // Permission step for a file outside the folder the server watches (e.g. an external drive).
  // The server remembers the answer, so this is asked once per file.
  function askAllow(p, then) {
    panel('Allow access to this file?',
      [`${fullPath(p)}\nis outside ${serverRoot || 'your home folder'}. Allow Markdown Editor to read it and save changes to it? You will not be asked again for this file.`],
      [
        ['Allow', async () => {
          try { await api('/api/allow', { path: p }, 8000); closePanel(); await then(); }
          catch (err) { setStatus(`Could not allow: ${err.message}`, true); }
        }, true],
        ['Cancel', closePanel],
      ]);
  }

  function askWhereItIs(name, original, why) {
    setStatus(why, true);
    panel(`Where is ${name}?`,
      ['Your browser does not say where a dropped file lives, and it was not found in your home folder or on a mounted drive. Choose it once (this also allows access on an external drive) and Save will overwrite it from then on.'],
      [
        ['Choose the file…', () => pickAndLink(original), true],
        ['Browse folders', () => browseFiles((p) => linkExisting(p, original))],
        ['Not now', closePanel],
      ]);
  }

  // Link a dropped file only through its EXACT full path. Never guess from the file name.
  //   - Chrome/Edge: the browser hands over a file handle (handled elsewhere)
  //   - Safari: the drop carries a file:// URL with the full path
  //   - anything else: the user picks the file in the OS dialog ("Choose the file…"), which gives the exact path
  const fileUrlToPath = (u) => {
    try {
      const url = new URL(u.trim());
      if (url.protocol !== 'file:') return null;
      let p = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      return p;
    } catch (e) { return null; }
  };

  async function bindViaServer(name, original, dropPath) {
    if (!dropPath) {
      link = null; showLink();
      askWhereItIs(name, original, `This browser does not reveal where ${name} is, so it was not linked`);
      return;
    }
    chipEl.className = 'link off';
    chipEl.textContent = 'Linking…';
    // The server accepts the path only if the file there has exactly the dropped content
    try {
      const r = await api('/api/resolve', { name, content: original, path: dropPath }, 9000);
      if (r.identical.length === 1) {
        link = { kind: 'server', path: r.identical[0], name: baseName(r.identical[0]) };
        baselineMtime = r.mtime || null;
        showLink();
        setStatus(`Linked to ${fullPath(r.identical[0])} — Save overwrites it`);
        return;
      }
    } catch (err) { /* handled below */ }
    link = null; showLink();
    setStatus(`${name}: the dropped path was not accepted — permission needed`, true);
    askAllow(dropPath, () => linkExisting(dropPath, original));
  }

  function loadFile(file, handle = null, dropPath = null) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const original = String(reader.result);
      applyDocument(original, file.name, handle ? { kind: 'fs', handle, name: handle.name } : null);
      if (handle) return;
      if (serverRoot) bindViaServer(file.name, original, dropPath);
      else {
        setStatus('Opened, but Save cannot overwrite this file yet. Click the "Not linked" chip to see why.', true);
        openDiag(false);
      }
    };
    reader.readAsText(file);
  }

  $('#btnSave').addEventListener('click', () => saveMd(false));
  const btnSaveAs = $('#btnSaveAs');
  if (canFS) btnSaveAs.hidden = false;
  btnSaveAs.addEventListener('click', () => saveMd(true));
  $('#btnExport').addEventListener('click', exportHtml);

  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      saveMd(ev.shiftKey);
    }
  });

  window.addEventListener('beforeunload', (ev) => {
    if (dirty && link) { ev.preventDefault(); ev.returnValue = ''; }
  });

  // Drag & drop a file anywhere on the page
  let dragDepth = 0;
  const hasFiles = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (ev) => { if (hasFiles(ev)) { dragDepth++; dropEl.classList.add('on'); } });
  window.addEventListener('dragleave', (ev) => { if (hasFiles(ev) && --dragDepth <= 0) { dragDepth = 0; dropEl.classList.remove('on'); } });
  window.addEventListener('dragover', (ev) => { if (hasFiles(ev)) ev.preventDefault(); });
  window.addEventListener('drop', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    dragDepth = 0;
    dropEl.classList.remove('on');
    const item = ev.dataTransfer.items && ev.dataTransfer.items[0];
    const file = ev.dataTransfer.files[0];
    // Safari exposes the dragged file's real location as a file:// URL; read it inside the event
    let dropPath = null;
    for (const t of ['public.file-url', 'text/uri-list', 'text/plain']) {
      let v = '';
      try { v = ev.dataTransfer.getData(t) || ''; } catch (e) { v = ''; }
      dropPath = fileUrlToPath(v.split(/\r?\n/).find((l) => l.startsWith('file:')) || '');
      if (dropPath) break;
    }
    if (item && typeof item.getAsFileSystemHandle === 'function') {
      // must be requested synchronously inside the drop event
      item.getAsFileSystemHandle().then(
        (h) => (h && h.kind === 'file' ? h.getFile().then((f) => loadFile(f, h)) : loadFile(file, null, dropPath)),
        () => loadFile(file, null, dropPath)
      );
    } else {
      loadFile(file, null, dropPath);
    }
  });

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
    if (link.kind === 'fs') return { text: lfText(await (await link.handle.getFile()).text()), mtime: null };
    const r = await api('/api/read', { path: link.path }, 8000);
    return { text: lfText(r.content), mtime: r.mtime || null };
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
    if (v === 'compare') { scheduleDiff(0); syncHlScroll(); }
  }
  async function setView(view, persist = true) {
    if (persist) { wanted = view; store.set(viewKey(), view); }
    let v = validView(view);
    if (v === 'compare' && !(await ensureBaseline())) v = codeLang ? 'edit' : 'split';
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
  const LH = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lh')) || 23.8;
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
  // The original gets the same coloring as the editor (Prism for code, the Markdown highlighter for
  // .md), cut into one HTML string per line; spans that cross a line break are closed and reopened.
  function splitHtmlLines(html) {
    const lines = [], open = [];
    let cur = '';
    const re = /<\/?[^>]+>|[^<]+/g;
    let m;
    while ((m = re.exec(html))) {
      const tok = m[0];
      if (tok[0] === '<') {
        if (tok[1] === '/') open.pop(); else if (!tok.endsWith('/>')) open.push(tok);
        cur += tok;
      } else {
        tok.split('\n').forEach((part, k) => {
          if (k > 0) { cur += '</span>'.repeat(open.length); lines.push(cur); cur = open.join(''); }
          cur += part;
        });
      }
    }
    lines.push(cur);
    return lines;
  }
  const plainOf = (h) => h.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
  let cmpHl = { src: null, lang: null, lines: [] };
  function originalLines(old) {
    if (cmpHl.src === old && cmpHl.lang === codeLang) return cmpHl.lines;
    const src = old.split('\n');
    let hl = null;
    try { hl = splitHtmlLines(highlightChunks(old).join('')); } catch (e) { hl = null; }
    // a line whose colored text does not match the source exactly falls back to plain text
    const lines = src.map((t, i) => (hl && hl[i] !== undefined && plainOf(hl[i]) === t ? hl[i] : escapeHtml(t)));
    cmpHl = { src: old, lang: codeLang, lines };
    return lines;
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
    cmpMap = r.map || [];
    // left: highlight bars behind the editor text (same font, so word marks line up)
    dlin.innerHTML = r.new.map((l) => `<div class="dl" style="top:calc(var(--padt) + ${l.i} * var(--lh))">${segHtml(l.s)}</div>`).join('');
    // right: the whole original file, nothing cut; changed lines marked
    const marks = new Map(r.old.map((l) => [l.i, l.s]));
    cmpEl.innerHTML = originalLines(old).map((h, i) => (marks.has(i)
      ? `<div class="cl del">${withEmphasis(h, marks.get(i))}</div>`
      : `<div class="cl">${h}</div>`)).join('');
    cmpLabel.textContent = r.new.length || r.old.length ? `On disk · +${r.new.length} −${r.old.length}` : 'On disk · no changes';
    syncHlScroll();
    cmpFromEditor();
  }

  $('#btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set(KEYS.theme, next);
  });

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
    const lh = LH(), y = editor.scrollTop, idx = Math.floor(y / lh);
    const line = cmpMap.length ? (cmpMap[Math.min(idx, cmpMap.length - 1)] ?? idx) : idx;
    cmpPane.scrollTop = line * lh + (y - idx * lh);
  }
  function editorFromCmp() {
    const lh = LH(), y = cmpPane.scrollTop, line = Math.floor(y / lh);
    let lo = 0, hi = cmpMap.length;                       // first new line whose old line is >= `line`
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cmpMap[mid] < line) lo = mid + 1; else hi = mid; }
    editor.scrollTop = (cmpMap.length ? lo : line) * lh + (y - line * lh);
  }
  const cmpScroll = (from, fn) => () => {
    if (app.dataset.view !== 'compare' || (syncing && syncing !== from)) return;
    syncing = from; fn();
    clearTimeout(sync.t); sync.t = setTimeout(() => { syncing = null; }, 90);
  };
  editor.addEventListener('scroll', cmpScroll(editor, cmpFromEditor));
  cmpPane.addEventListener('scroll', cmpScroll(cmpPane, editorFromCmp));
  editor.addEventListener('scroll', () => { if (app.dataset.view === 'split') sync(editor, previewPane); });
  previewPane.addEventListener('scroll', () => { if (app.dataset.view === 'split') sync(previewPane, editor); });

  /* ---------- File handed over by MD Editor.app (opened with ?open) ---------- */
  async function openHandedOver(file) {
    let r;
    try { r = await api('/api/last', file ? { path: file } : {}, 8000); }
    catch (err) { setStatus(`Could not open the file from MD Editor: ${err.message}`, true); return; }
    if (!r.path) { setStatus('MD Editor did not hand over a file', true); return; }
    if (dirty && link && !confirm(`You have unsaved changes in ${link.name}.\nOpen ${r.name} anyway?`)) return;
    applyDocument(r.content, r.name, { kind: 'server', path: r.path, name: r.name }, r.mtime || null);
  }
  async function openLastFromLauncher() {
    const file = new URLSearchParams(location.search).get('file');   // set per tab by MD Editor.app
    history.replaceState(null, '', location.pathname + (TAB ? `?tab=${TAB}` : ''));   // a reload must not re-open it
    return openHandedOver(file);
  }

  // MD Editor.app suspends background tabs (frees their web process); it calls this first so the
  // debounced draft save cannot be lost.
  window.mdEditorFlush = () => {
    clearTimeout(saveTimer);
    store.set(KEYS.doc, editor.value);
    store.set(KEYS.name, nameInput.value);
    store.set(KEYS.docOf, linkId());
    histSave();
    return true;
  };

  // Read by MD Editor.app to avoid opening the same file in two tabs
  window.mdEditorIsBlank = () => {
    const sample = $('#sample').textContent.replace(/^\n/, '');
    return !link && !dirty && (editor.value.trim() === '' || editor.value === sample);
  };
  window.mdEditorLinkPath = () => (link && link.kind === 'server' ? fullPath(link.path) : null);

  /* ---------- Boot ---------- */
  setDocExt(store.get(KEYS.ext) || 'md');
  const saved = store.get(KEYS.doc);
  editor.value = saved !== null ? saved : $('#sample').textContent.replace(/^\n/, '');
  histLoad();
  nameInput.value = store.get(KEYS.name) || 'untitled';
  fitName();
  updateTitle();
  wanted = store.get(viewKey()) || '';
  refreshView();
  render();
  restoreLink().then(() => {
    if (link) setStatus(`Linked to ${link.kind === 'server' ? link.path : link.name} — Save overwrites it`);
    return detectServer();
  }).then(async () => {
    // a restored link has no disk copy yet: read it once so Unsaved is exact
    if (link && baseline === null && await ensureBaseline()) { dirty = lfText(editor.value) !== baseline; showLink(); }
    refreshView();       // Compare becomes available once the link and the server are known
    // Toolbar "+" / ⌘O: the app picked a file (and approved it with the helper) for this tab. Defined
    // only now so the app cannot call it while restoreLink() could still overwrite the result.
    window.mdEditorOpenFile = async (path) => { await openHandedOver(path); editor.focus(); return true; };
    if (serverRoot && new URLSearchParams(location.search).has('open')) return openLastFromLauncher();
  });
})();