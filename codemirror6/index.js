// codemirror6/index.js

import { StreamLanguage, LanguageSupport, syntaxHighlighting, HighlightStyle, foldGutter, foldKeymap, indentOnInput, bracketMatching, defaultHighlightStyle, syntaxTree } from "@codemirror/language";
import { Tag, tags as t } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { sass } from "@codemirror/lang-sass";
import { less } from "@codemirror/lang-less";
import { json } from "@codemirror/lang-json";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { xml } from "@codemirror/lang-xml";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { php } from "@codemirror/lang-php";
import { kotlin, csharp, scala, dart, objectiveC } from "@codemirror/legacy-modes/mode/clike";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { EditorState, Compartment, Annotation, Prec } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyField, historyKeymap, insertTab, indentLess, undo, redo, undoDepth, redoDepth } from "@codemirror/commands";
import {
  search,
  highlightSelectionMatches,
  searchKeymap,
  findNext,
  findPrevious,
  selectMatches,
  replaceNext,
  replaceAll,
  closeSearchPanel,
  openSearchPanel,
  getSearchQuery,
  setSearchQuery,
  SearchQuery,
} from "@codemirror/search";
import { MergeView, Change, diff as mergeDiff } from "@codemirror/merge";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { oneDark, oneDarkTheme } from "@codemirror/theme-one-dark";


// Custom tags so each log element can be styled independently.
const logTags = {
  timestamp: Tag.define(),
  fatal: Tag.define(),
  error: Tag.define(),
  warn: Tag.define(),
  info: Tag.define(),
  debug: Tag.define(),
  url: Tag.define(),
  key: Tag.define(),
  number: Tag.define(),
  string: Tag.define(),
};

const RE = {
  timestamp:
    /^\[?\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?\]?/,
  time: /^\[?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]?/,
  severity: /^(FATAL|CRITICAL|SEVERE|ERROR|WARNING|WARN|INFO|NOTICE|DEBUG|TRACE|VERBOSE)\b/,
  url: /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>)\]]+/,
  key: /^[A-Za-z_][\w.-]*(?==)/,
  number: /^[+-]?\d+(?:\.\d+)?(?:[a-zA-Z%]{1,3})?\b/,
  word: /^[A-Za-z_][\w.-]*/,
};

const SEVERITY = {
  FATAL: "logFatal",
  CRITICAL: "logFatal",
  SEVERE: "logError",
  ERROR: "logError",
  WARN: "logWarn",
  WARNING: "logWarn",
  INFO: "logInfo",
  NOTICE: "logInfo",
  DEBUG: "logDebug",
  TRACE: "logDebug",
  VERBOSE: "logDebug",
};

const logParser = {
  name: "log",
  token(stream) {
    if (stream.eatSpace()) return null;
    let m;
    if (stream.match(RE.timestamp) || stream.match(RE.time)) return "logTimestamp";
    if ((m = stream.match(RE.severity))) return SEVERITY[m[1]];
    if (stream.match(RE.url)) return "logUrl";
    if (stream.match(RE.key)) return "logKey";
    if (stream.peek() === "=") {
      stream.next();
      return "operator";
    }
    const q = stream.peek();
    if (q === '"' || q === "'") {
      stream.next();
      let escaped = false, c;
      while ((c = stream.next()) != null) {
        if (c === q && !escaped) break;
        escaped = !escaped && c === "\\";
      }
      return "logString";
    }
    if (stream.match(RE.number)) return "logNumber";
    if (stream.match(RE.word)) return null; // plain word: don't split digits out of identifiers
    stream.next();
    return null;
  },
  tokenTable: {
    logTimestamp: logTags.timestamp,
    logFatal: logTags.fatal,
    logError: logTags.error,
    logWarn: logTags.warn,
    logInfo: logTags.info,
    logDebug: logTags.debug,
    logUrl: logTags.url,
    logKey: logTags.key,
    logNumber: logTags.number,
    logString: logTags.string,
  },
};

// Colors follow the One Dark palette by default. Every colour is a CSS variable, so the app's
// stylesheet can restyle the log language per theme (e.g. :root[data-theme="light"] { --log-warn: #946a00 }).
const logHighlightStyle = HighlightStyle.define([
  { tag: logTags.timestamp, color: "var(--log-timestamp, #56b6c2)" },
  { tag: logTags.fatal, color: "var(--log-fatal, #ff6b78)", fontWeight: "bold" },
  { tag: logTags.error, color: "var(--log-error, #e06c75)", fontWeight: "bold" },
  { tag: logTags.warn, color: "var(--log-warn, #e5c07b)", fontWeight: "bold" },
  { tag: logTags.info, color: "var(--log-info, #98c379)", fontWeight: "bold" },
  { tag: logTags.debug, color: "var(--log-debug, #61afef)", fontWeight: "bold" },
  { tag: logTags.url, color: "var(--log-url, #61afef)", textDecoration: "underline" },
  { tag: logTags.key, color: "var(--log-key, #c678dd)" },
  { tag: logTags.number, color: "var(--log-number, #d19a66)" },
  { tag: logTags.string, color: "var(--log-string, #98c379)" },
]);

function logLanguage({ highlight = true } = {}) {
  const parser = StreamLanguage.define(logParser);

  return highlight
    ? [parser, syntaxHighlighting(logHighlightStyle)]
    : parser;
}

// Legacy (CodeMirror 5 style) modes


const legacy = (mode) => () => StreamLanguage.define(mode);

// Fence tags that differ from a LANGUAGES key (```bash, ```kt, ```markup ...).
const FENCE_ALIAS = {
  ts: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript",
  sh: "shell", bash: "shell", zsh: "shell", console: "shell", command: "shell",
  rs: "rust", kt: "kotlin", kts: "kotlin", py: "python", yml: "yaml",
  json5: "json", webmanifest: "json",
  htm: "html", markup: "html", svg: "xml",
  plist: "xml", xsd: "xml", xsl: "xml", xib: "xml", storyboard: "xml",
  c: "c/c++", h: "c/c++", cpp: "c/c++", "c++": "c/c++", cc: "c/c++", cxx: "c/c++", hpp: "c/c++", hh: "c/c++", hxx: "c/c++",
  cs: "c#", csharp: "c#", objc: "objective-c", m: "objective-c", mm: "objective-c", ps1: "powershell",
  docker: "dockerfile", rb: "ruby", golang: "go", patch: "diff",
  properties: "properties", ini: "properties", cfg: "properties",
  pl: "perl", pm: "perl", gradle: "groovy", proto: "protobuf",
};
const fenceCache = new Map();

/** Markdown `codeLanguages` resolver: ```sql / ```rust / ... get real syntax colours inside .md files. */
function fenceLanguage(info) {
  const key = String(info || "").trim().split(/[\s{]/)[0].toLowerCase();
  if (!key) return null;
  if (fenceCache.has(key)) return fenceCache.get(key);
  const name = FENCE_ALIAS[key] || key;
  let lang = null;
  // "log" and "markdown" are skipped on purpose: log colours live in its own extension, markdown would recurse.
  if (name !== "log" && name !== "markdown" && name !== "text" && LANGUAGES[name]) {
    const ext = LANGUAGES[name]();
    lang = ext instanceof LanguageSupport ? ext.language : (ext && ext.parser ? ext : null);
  }
  fenceCache.set(key, lang);
  return lang;
}

// name -> factory returning an extension
const LANGUAGES = {
  javascript: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  typescript: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  json: () => json(),
  html: () => html(),
  css: () => css(),
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  less: () => less(),
  markdown: () => markdown({ base: markdownLanguage, codeLanguages: fenceLanguage }), // GFM: tables, task lists, strikethrough
  python: () => python(),
  java: () => java(),
  "c/c++": () => cpp(),
  rust: () => rust(),
  go: () => go(),
  xml: () => xml(),
  sql: () => sql(),
  yaml: () => yaml(),
  php: () => php(),
  kotlin: legacy(kotlin),
  swift: legacy(swift),
  "c#": legacy(csharp),
  scala: legacy(scala),
  dart: legacy(dart),
  "objective-c": legacy(objectiveC),
  shell: legacy(shell),
  ruby: legacy(ruby),
  toml: legacy(toml),
  properties: legacy(properties),
  dockerfile: legacy(dockerFile),
  lua: legacy(lua),
  perl: legacy(perl),
  powershell: legacy(powerShell),
  diff: legacy(diff),
  groovy: legacy(groovy),
  protobuf: legacy(protobuf),
  cmake: legacy(cmake),
  log: () => StreamLanguage.define(logParser),
  text: () => [],
};

const EXT = {
  js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript",
  tsx: "tsx",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json",
  html: "html", htm: "html", xhtml: "html",
  css: "css", scss: "scss", sass: "sass", less: "less",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  py: "python", pyw: "python",
  java: "java",
  c: "c/c++", h: "c/c++", cpp: "c/c++", cc: "c/c++", cxx: "c/c++", hpp: "c/c++", hh: "c/c++", hxx: "c/c++",
  rs: "rust",
  go: "go",
  xml: "xml", svg: "xml", plist: "xml", xsd: "xml", xsl: "xml", xib: "xml", storyboard: "xml",
  sql: "sql",
  yml: "yaml", yaml: "yaml",
  php: "php",
  kt: "kotlin", kts: "kotlin",
  swift: "swift",
  cs: "c#",
  scala: "scala",
  dart: "dart",
  m: "objective-c", mm: "objective-c",
  sh: "shell", bash: "shell", zsh: "shell", command: "shell",
  rb: "ruby",
  toml: "toml",
  properties: "properties", ini: "properties", cfg: "properties",
  lua: "lua",
  pl: "perl", pm: "perl",
  ps1: "powershell",
  diff: "diff", patch: "diff",
  groovy: "groovy", gradle: "groovy",
  proto: "protobuf",
  cmake: "cmake",
  log: "log",
  mdown: "markdown",
  txt: "text",
};

const NAMES = {
  dockerfile: "dockerfile",
  "cmakelists.txt": "cmake",
  ".bashrc": "shell", ".zshrc": "shell", ".profile": "shell",
};

/** Returns a language name for a file name/path, or null if unknown. */
function detectLanguage(filename = "") {
  const base = filename.split(/[\\/]/).pop().toLowerCase();
  if (NAMES[base]) return NAMES[base];
  if (/\.log(\.\d+)?$/.test(base)) return "log"; // app.log, app.log.1
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? EXT[base.slice(dot + 1)] || null : null;
}

/** Returns a CodeMirror extension for a language name, or [] if unknown. */
function languageExtension(name, { highlight = true } = {}) {
  // Log highlighting is custom, so it must be separately configurable.
  if (name === "log") {
    return logLanguage({ highlight });
  }

  const make = LANGUAGES[name];
  return make ? make() : [];
}

function toExtensionArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * "app" theme: every colour is a CSS variable from static/style.css (--panel, --text, --sel, --t-kw ...),
 * so it follows the app's light/dark switch (data-theme) with no reconfigure and no JS.
 */
const appTheme = EditorView.theme({
  "&": { color: "var(--text)", backgroundColor: "var(--panel)" },
  ".cm-content": { caretColor: "var(--text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--sel)",
  },
  ".cm-activeLine": { backgroundColor: "var(--hover)" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", border: "none" },
  ".cm-activeLineGutter": { backgroundColor: "var(--hover)", color: "var(--text)" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--inline-bg)", border: "none", color: "var(--muted)" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--sel)", outline: "none" },
  ".cm-selectionMatch": { backgroundColor: "var(--inline-bg)" },
  ".cm-searchMatch": { backgroundColor: "var(--sel)" },
});

const appHighlightStyle = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--t-comment)", fontStyle: "italic" },
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.tagName], color: "var(--t-kw)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.character, t.attributeValue], color: "var(--t-str)" },
  { tag: [t.number, t.bool, t.null, t.atom, t.integer, t.float], color: "var(--t-num)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.labelName], color: "var(--t-fn)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--t-prop)" },
  { tag: [t.typeName, t.className, t.namespace, t.annotation, t.meta, t.processingInstruction], color: "var(--t-meta)" },
  { tag: [t.operator, t.compareOperator, t.logicOperator, t.arithmeticOperator, t.definitionOperator], color: "var(--t-op)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.angleBracket, t.squareBracket, t.paren, t.brace], color: "var(--t-punct)" },
  { tag: [t.variableName, t.self], color: "var(--text)" },
  { tag: t.special(t.variableName), color: "var(--t-var)" },
  { tag: t.heading, color: "var(--t-fn)", fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--t-fn)", textDecoration: "underline" },
  { tag: t.quote, color: "var(--muted)" },
  { tag: t.monospace, color: "var(--t-str)" },
  { tag: t.inserted, color: "var(--t-ins)" },
  { tag: t.deleted, color: "var(--t-del)" },
  { tag: t.invalid, color: "var(--t-var)" },
]);

/**
 * theme:
 *   "app"              Follows static/style.css CSS variables (light + dark automatically).
 *   "oneDark"          Built-in dark theme and syntax colors.
 *   "none"             No theme.
 *   Editor extension   Your custom theme.
 *   Extension[]        Multiple custom theme extensions.
 *
 * When colorization is disabled, the built-in One Dark syntax
 * highlighting extension is omitted, but its editor appearance remains.
 */
function resolveTheme(theme, colorize) {
  if (theme === "app") {
    return colorize ? [appTheme, syntaxHighlighting(appHighlightStyle)] : appTheme;
  }

  if (theme === "oneDark") {
    return colorize ? oneDark : oneDarkTheme;
  }

  if (theme === "none" || theme == null) {
    return [];
  }

  if (typeof theme === "string") {
    throw new TypeError(`Unsupported CodeMirror theme: ${theme}`);
  }

  return toExtensionArray(theme);
}

// Marks changes made through setValue()/setModifiedValue() etc., so onChange can tell them from typing.
const programmaticChange = Annotation.define();

const gutterExt = (activeLineGutter = true) => [
  lineNumbers(),
  activeLineGutter ? highlightActiveLineGutter() : [],
];

const readOnlyExtensions = (readOnly) => [
  EditorState.readOnly.of(Boolean(readOnly)),
  EditorView.editable.of(!readOnly),
];

/* ---------- Markdown link targets (Cmd+click) ---------- */
function cleanLinkDestination(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
  return s.replace(/\\([\\!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

function normalizeLinkLabel(s) {
  return String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function linkTargetFromNode(state, node) {
  const doc = state.doc;
  if (node.name === "URL") {
    const href = cleanLinkDestination(doc.sliceString(node.from, node.to));
    return href ? { href } : null;
  }
  if (node.name === "Autolink" || node.name === "LinkReference") {
    const url = node.getChild("URL");
    if (!url) return null;
    const href = cleanLinkDestination(doc.sliceString(url.from, url.to));
    return href ? { href } : null;
  }
  if (node.name === "Link" || node.name === "Image") {
    const url = node.getChild("URL");
    if (url) {
      const href = cleanLinkDestination(doc.sliceString(url.from, url.to));
      return href ? { href } : null;
    }
    const marks = node.getChildren("LinkMark");
    const labelNode = node.getChild("LinkLabel");
    // Inline link with an empty destination: [text]() / ![alt]() has no target.
    if (!labelNode && marks.length >= 4) return null;
    let label = "";
    if (labelNode) {
      const raw = doc.sliceString(labelNode.from, labelNode.to);
      label = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    }
    if (!label.trim() && marks.length >= 2) {
      label = doc.sliceString(marks[0].to, marks[1].from);
    }
    label = normalizeLinkLabel(label);
    return label ? { ref: label } : null;
  }
  return null;
}

function linkTargetAt(view, pos) {
  const { state } = view;
  const tree = syntaxTree(state);
  for (const bias of [1, -1]) {
    let urlNode = null;
    for (let node = tree.resolveInner(pos, bias); node; node = node.parent) {
      const name = node.name;
      if (name === "URL") {
        urlNode = node;
        continue;
      }
      if (name === "Link" || name === "Image" || name === "Autolink" || name === "LinkReference") {
        const target = linkTargetFromNode(state, node);
        if (target) return target;
      }
      if (name === "Document") break;
    }
    if (urlNode) {
      const target = linkTargetFromNode(state, urlNode);
      if (target) return target;
    }
  }
  return null;
}

/* Show a pointer cursor while Cmd is held over a link (no underline / colour change). */
function linkHoverCursor() {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.metaDown = false;
      this.lastPos = null;
      this.overLink = false;
      this.onMove = (event) => {
        const rect = this.view.contentDOM.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) {
          this.lastPos = null;
          this.setCursor(false);
          return;
        }
        this.lastPos = { x: event.clientX, y: event.clientY };
        this.metaDown = event.metaKey;
        this.update(event.metaKey);
      };
      this.onLeave = () => {
        this.lastPos = null;
        this.setCursor(false);
      };
      this.onKey = (event) => {
        if (event.key === "Meta" || event.key === "OS") {
          this.metaDown = event.type === "keydown";
        } else if (event.type === "keydown" && event.metaKey) {
          this.metaDown = true;
        }
        this.update(this.metaDown);
      };
      this.onBlur = () => {
        this.metaDown = false;
        this.setCursor(false);
      };
      this.onScroll = () => this.update(this.metaDown);
      view.dom.addEventListener("mousemove", this.onMove);
      view.dom.addEventListener("mouseleave", this.onLeave);
      view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      window.addEventListener("keydown", this.onKey, true);
      window.addEventListener("keyup", this.onKey, true);
      window.addEventListener("blur", this.onBlur);
    }
    update(meta) {
      if (!meta || !this.lastPos) {
        this.setCursor(false);
        return;
      }
      const pos = this.view.posAtCoords(this.lastPos);
      this.setCursor(pos != null && !!linkTargetAt(this.view, pos));
    }
    setCursor(on) {
      if (this.overLink === on) return;
      this.overLink = on;
      const cursor = on ? "pointer" : "";
      this.view.dom.style.cursor = cursor;
      this.view.contentDOM.style.cursor = cursor;
    }
    destroy() {
      this.view.dom.removeEventListener("mousemove", this.onMove);
      this.view.dom.removeEventListener("mouseleave", this.onLeave);
      this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
      window.removeEventListener("keydown", this.onKey, true);
      window.removeEventListener("keyup", this.onKey, true);
      window.removeEventListener("blur", this.onBlur);
      this.view.dom.style.cursor = "";
      this.view.contentDOM.style.cursor = "";
    }
  });
}

function createCompartments() {
  return {
    gutter: new Compartment(),
    syntax: new Compartment(),
    theme: new Compartment(),
    language: new Compartment(),
    readOnly: new Compartment(),
    wrapping: new Compartment(),
    diff: new Compartment(),
    placeholder: new Compartment(),   // MD Editor addition: editable placeholder text
  };
}

/**
 * Side A is the original document and is displayed on the left.
 * Side B is the modified document and is displayed on the right.
 *
 * Colors can be customized when creating or reconfiguring a compare view.
 */
function createDiffOverlayTheme(colors = {}) {
  const {
    removedLine = "var(--del-bg, rgba(248, 81, 73, 0.15))",
    addedLine = "var(--add-bg, rgba(46, 160, 67, 0.15))",
    removedText = "var(--del-em, rgba(248, 81, 73, 0.30))",
    addedText = "var(--add-em, rgba(46, 160, 67, 0.30))",
  } = colors || {};

  // FIX 1: @codemirror/merge marks chunk widgets with cm-deletedChunk /
  // cm-insertedChunk (not cm-deletedLine / cm-insertedLine).
  return EditorView.theme({
    "&.cm-merge-a .cm-changedLine, &.cm-merge-a .cm-deletedChunk": {
      backgroundColor: removedLine,
    },

    "&.cm-merge-b .cm-changedLine, &.cm-merge-b .cm-insertedChunk": {
      backgroundColor: addedLine,
    },

    "&.cm-merge-a .cm-changedText": {
      backgroundColor: removedText,
    },

    "&.cm-merge-b .cm-changedText": {
      backgroundColor: addedText,
    },
  });
}

/**
 * Count how many matches the current search query has in the document.
 *
 * Accepts an EditorView, an EditorState, or a wrapper editor object that
 * exposes `.view`. Returns 0 when there is no valid query.
 */
function countSearchMatches(viewOrState) {
  const view =
    viewOrState && viewOrState.view ? viewOrState.view : viewOrState;
  const state = view && view.state ? view.state : viewOrState;
  if (!state) return 0;

  let query;
  try {
    query = getSearchQuery(state);
  } catch (e) {
    return 0;
  }
  if (!query || !query.valid) return 0;

  let count = 0;
  try {
    const cursor = query.getCursor(state);
    // eslint-disable-next-line no-unused-vars
    for (const _ of cursor) {
      // A huge document with a common query must not freeze the UI. 1001 is the "1000+" sentinel.
      if (++count > 1000) return 1001;
    }
  } catch (e) {
    return 0;
  }
  return count;
}

/**
 * True when `pos` (or the main selection head) sits inside a Markdown fenced/indented code block.
 * Accepts an EditorView, an EditorState, or the wrapper editor object. The answer comes from the
 * syntax tree, so no text is scanned in the web-content process.
 */
function isInFencedCode(viewOrState, pos = null) {
  const view = viewOrState && viewOrState.view ? viewOrState.view : viewOrState;
  const state = view && view.state ? view.state : viewOrState;
  if (!state || !state.doc) return false;
  const at = pos == null ? state.selection.main.head : pos;
  try {
    let node = syntaxTree(state).resolveInner(at, -1);
    while (node) {
      if (node.name === "FencedCode" || node.name === "CodeBlock") return true;
      node = node.parent;
    }
  } catch (e) {
    // A tree that has not been parsed this far cannot answer; treat it as plain text.
  }
  return false;
}

/**
 * A small DOM helper (mirrors CodeMirror's internal `elt`).
 */
function cmElt(tag, props, children) {
  const el = document.createElement(tag);
  if (props) {
    for (const key in props) {
      const value = props[key];
      if (key === "class") el.className = value;
      else if (key === "style") el.style.cssText = value;
      else if (key.startsWith("on") && typeof value === "function") {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        el.setAttribute(key, "");
      } else if (value != null && value !== false) {
        el.setAttribute(key, String(value));
      }
    }
  }
  if (children != null) {
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child == null) continue;
      el.appendChild(
        typeof child === "string" ? document.createTextNode(child) : child,
      );
    }
  }
  return el;
}

/**
 * Default search panel, extended with a live match counter.
 */
class CountingSearchPanel {
  constructor(view, config = {}) {
    this.view = view;
    this.config = config || {};
    this.top = Boolean(this.config.top);

    let query;
    try {
      query = getSearchQuery(view.state);
    } catch (e) {
      query = new SearchQuery({ search: "" });
    }
    if (!query) query = new SearchQuery({ search: "" });
    this.query = query;

    this.commit = this.commit.bind(this);

    this.searchField = cmElt("input", {
      value: this.query.search,
      placeholder: this.phrase("Find"),
      "aria-label": this.phrase("Find"),
      class: "cm-textfield",
      name: "search",
      form: "",
      "main-field": "true",
      onchange: this.commit,
      onkeyup: this.commit,
    });

    this.replaceField = cmElt("input", {
      value: this.query.replace,
      placeholder: this.phrase("Replace"),
      "aria-label": this.phrase("Replace"),
      class: "cm-textfield",
      name: "replace",
      form: "",
      onchange: this.commit,
      onkeyup: this.commit,
    });

    this.caseField = cmElt("input", {
      type: "checkbox",
      name: "case",
      form: "",
      checked: this.query.caseSensitive,
      onchange: this.commit,
    });

    this.reField = cmElt("input", {
      type: "checkbox",
      name: "re",
      form: "",
      checked: this.query.regexp,
      onchange: this.commit,
    });

    this.wordField = cmElt("input", {
      type: "checkbox",
      name: "word",
      form: "",
      checked: this.query.wholeWord,
      onchange: this.commit,
    });

    this.countField = cmElt("span", {
      class: "cm-search-count",
      style: "margin:0 .6em; font-size:90%; color:inherit; opacity:.8;",
    }, "0 matches");
    this.countTimer = 0;

    const button = (name, onclick, content) =>
      cmElt("button", { class: "cm-button", name, onclick, type: "button" }, content);

    this.dom = cmElt("div", { onkeydown: (e) => this.keydown(e), class: "cm-search" }, [
      this.searchField,
      button("next", () => findNext(view), [this.phrase("next")]),
      button("prev", () => findPrevious(view), [this.phrase("previous")]),
      button("select", () => selectMatches(view), [this.phrase("all")]),
      this.countField,
      cmElt("label", null, [this.caseField, this.phrase("match case")]),
      cmElt("label", null, [this.reField, this.phrase("regexp")]),
      cmElt("label", null, [this.wordField, this.phrase("by word")]),
      ...(view.state.readOnly
        ? []
        : [
            cmElt("br"),
            this.replaceField,
            button("replace", () => replaceNext(view), [this.phrase("replace")]),
            button("replaceAll", () => replaceAll(view), [this.phrase("replace all")]),
          ]),
      cmElt("button", {
        name: "close",
        onclick: () => closeSearchPanel(view),
        "aria-label": this.phrase("close"),
        type: "button",
      }, ["×"]),
    ]);

    this.scheduleCount();
  }

  phrase(text) {
    return this.view.state.phrase(text);
  }

  commit() {
    let query;
    try {
      query = new SearchQuery({
        search: this.searchField.value,
        caseSensitive: this.caseField.checked,
        regexp: this.reField.checked,
        wholeWord: this.wordField.checked,
        replace: this.replaceField.value,
      });
    } catch (e) {
      return;
    }
    if (!query.eq(this.query)) {
      this.query = query;
      this.view.dispatch({ effects: setSearchQuery.of(query) });
    }
    this.scheduleCount();
  }

  keydown(e) {
    // Minimal: let Enter trigger findNext/findPrevious.
    if (e.keyCode === 13 && e.target === this.searchField) {
      e.preventDefault();
      (e.shiftKey ? findPrevious : findNext)(this.view);
    } else if (e.keyCode === 13 && e.target === this.replaceField) {
      e.preventDefault();
      replaceNext(this.view);
    }
  }

  update(update) {
    let queryChanged = false;
    for (const tr of update.transactions) {
      for (const effect of tr.effects) {
        if (effect.is && effect.is(setSearchQuery)) {
          if (!effect.value.eq(this.query)) {
            this.setQuery(effect.value);
            queryChanged = true;
          }
        }
      }
    }
    // Sync if query changed without effect (defensive).
    try {
      const current = getSearchQuery(update.state);
      if (current && !current.eq(this.query)) {
        this.setQuery(current);
        queryChanged = true;
      }
    } catch (e) {}
    if (update.docChanged || queryChanged) this.scheduleCount();
  }

  setQuery(query) {
    this.query = query;
    this.searchField.value = query.search;
    this.replaceField.value = query.replace;
    this.caseField.checked = query.caseSensitive;
    this.reField.checked = query.regexp;
    this.wordField.checked = query.wholeWord;
  }

  mount() {
    this.searchField.select();
  }

  get pos() {
    return 80;
  }

  updateCount() {
    const count = countSearchMatches(this.view);
    const text =
      count === 0
        ? "0 matches"
        : count === 1
        ? "1 match"
        : count > 1000
        ? "1000+ matches"
        : `${count} matches`;
    this.countField.textContent = text;
  }

  scheduleCount() {
    clearTimeout(this.countTimer);
    this.countTimer = setTimeout(() => this.updateCount(), 150);
  }
}

/**
 * WebKit (Safari 26 / the app's WKWebView) scrolls the content to the caret
 * asynchronously when the editor regains focus. CodeMirror's focusPreventScroll
 * restores the scroll position synchronously, so a click far away from the old
 * caret still makes the viewport snap back to that old position afterwards.
 *
 * Capture the scroll position before CodeMirror focuses the editor, then put it
 * back over the next few frames when the browser moved it. A small move is left
 * alone: that is CodeMirror's own (legitimate) adjustment for the click.
 */
const keepScrollOnFocus = EditorView.domEventObservers({
  mousedown(event, view) {
    if (view.hasFocus || event.button !== 0) return;
    const scroller = view.scrollDOM;
    const before = scroller.scrollTop;
    let frames = 0;
    let cancelled = false;

    // A real user scroll during the check wins over the restore.
    const cleanup = () => {
      scroller.removeEventListener("wheel", cancel);
      scroller.removeEventListener("touchmove", cancel);
    };
    const cancel = () => { cancelled = true; cleanup(); };
    scroller.addEventListener("wheel", cancel, { passive: true });
    scroller.addEventListener("touchmove", cancel, { passive: true });

    const check = () => {
      if (cancelled) return;
      if (Math.abs(scroller.scrollTop - before) > scroller.clientHeight / 2) {
        scroller.scrollTop = before;
      }
      // WebKit's scroll-to-caret can land a frame or two after the focus.
      if (++frames < 4) requestAnimationFrame(check);
      else cleanup();
    };
    requestAnimationFrame(check);
  },
});

/**
 * Builds the common CodeMirror extension set.
 *
 * Feature options are customizable independently:
 * lineNumbers, syntaxHighlighting, folding, bracketMatching,
 * closeBrackets, autocompletion, search, history, activeLine,
 * activeLineGutter, selectionMatches, rectangularSelection,
 * crosshairCursor, lineWrapping, theme, extensions, and onChange.
 */
function buildEditorExtensions(options = {}, compartments = null) {
  const {
    language,
    lineNumbers: showLineNumbers = true,
    readOnly = false,
    syntaxHighlighting: colorize = true,
    theme = "oneDark",
    lineWrapping = false,
    lean = false,

    folding = true,
    bracketMatching: enableBracketMatching = true,
    closeBrackets: enableCloseBrackets = true,
    autocompletion: enableAutocompletion = false,
    search: searchOption = true,
    onSearchCountChange,
    history: enableHistory = true,

    activeLine = true,
    activeLineGutter = true,
    selectionMatches = true,
    rectangularSelection: enableRectangularSelection = true,
    crosshairCursor: enableCrosshairCursor = true,

    extensions = [],
    onChange,
    onSelectionChange,

    // nativeTab(view) -> true: Tab is NOT consumed, so WebKit can accept its inline writing
    // suggestion (or move focus to #tabSink, which the app treats as "indent instead").
    nativeTab,
    // Extra KeyBinding[] at the highest precedence (Mod-b / Mod-i / Mod-k / Mod-e ...).
    keybindings = [],
    // Cmd+click on a Markdown link: called with { href } or { ref } (reference-style label).
    onLinkClick,

    // Placeholder text shown while the document is empty (MD Editor addition).
    placeholder: placeholderText,

    compareMode = false,
    diffOverlay = true,
    diffColors = {},
  } = options;

  const leanMode = Boolean(lean);
  const enableFolding = Boolean(folding) && !leanMode;
  const showActiveLine = Boolean(activeLine) && !leanMode;
  const showSelectionMatches = Boolean(selectionMatches) && !leanMode;
  const showRectangularSelection = Boolean(enableRectangularSelection) && !leanMode;
  const showCrosshairCursor = Boolean(enableCrosshairCursor) && !leanMode;
  const wrapLines = Boolean(lineWrapping) && !leanMode;

  const searchEnabled = searchOption !== false;
  const searchConfig =
    typeof searchOption === "object" && searchOption !== null
      ? { ...searchOption }
      : {};
  const searchExtensionFactory = () =>
    search({
      ...searchConfig,
      createPanel: (view) =>
        new CountingSearchPanel(view, searchConfig),
    });

  const slot = (name, extension) =>
    compartments ? compartments[name].of(extension) : extension;

  const keyBindings = [
    ...(enableCloseBrackets ? closeBracketsKeymap : []),
    ...defaultKeymap,
    ...(searchEnabled ? searchKeymap : []),
    ...(enableHistory ? historyKeymap : []),
    ...(enableFolding ? foldKeymap : []),
    ...(enableAutocompletion ? completionKeymap : []),
    {
      key: "Tab",
      run: (view) => (nativeTab && nativeTab(view) ? false : insertTab(view)),
      shift: indentLess,
    },
  ];

    return [
    slot(
      "gutter",
      showLineNumbers ? gutterExt(activeLineGutter && !leanMode) : [],
    ),

    enableFolding ? foldGutter() : [],

    highlightSpecialChars(),

    enableHistory ? history() : [],

    drawSelection(),
    dropCursor(),

    // Keep the viewport where the user scrolled it when a click focuses the editor
    // (WebKit scrolls to the old caret asynchronously; see keepScrollOnFocus).
    keepScrollOnFocus,

    // Cmd+click on a Markdown link opens it instead of moving the caret.
    typeof onLinkClick === "function"
      ? EditorView.domEventHandlers({
          mousedown(event, view) {
            if (!event.metaKey || event.button !== 0 || event.altKey || event.ctrlKey || event.shiftKey) {
              return false;
            }
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            const target = linkTargetAt(view, pos);
            if (!target) return false;
            event.preventDefault();
            onLinkClick(target, { view, pos });
            return true;
          },
        })
      : [],

    // Cmd+hover over a link shows the pointer cursor.
    typeof onLinkClick === "function" ? linkHoverCursor() : [],

    EditorState.allowMultipleSelections.of(true),

    indentOnInput(),

    // macOS / browser native spell check + autocorrect.
    // Shared by the single editor and both comparison panes.
    EditorView.contentAttributes.of({
      spellcheck: leanMode ? "false" : "true",
      autocorrect: leanMode ? "off" : "on",
      autocapitalize: "off",
      autocomplete: "on",
      writingsuggestions: leanMode ? "false" : "true", // macOS inline predictive text (same attribute the old textarea had)
    }),

    slot(
      "syntax",
      colorize
        ? syntaxHighlighting(defaultHighlightStyle, { fallback: true })
        : [],
    ),

    enableBracketMatching && !leanMode ? bracketMatching() : [],
    enableCloseBrackets && !leanMode ? closeBrackets() : [],
    enableAutocompletion ? autocompletion() : [],

    showRectangularSelection ? rectangularSelection() : [],
    showCrosshairCursor ? crosshairCursor() : [],

    showActiveLine ? highlightActiveLine() : [],
    showSelectionMatches ? highlightSelectionMatches() : [],
    searchEnabled ? searchExtensionFactory() : [],

    Prec.high(keymap.of(keybindings)),
    keymap.of(keyBindings),

    slot("theme", resolveTheme(theme, colorize)),

    slot(
      "language",
      languageExtension(language, { highlight: colorize }),
    ),

    slot("readOnly", readOnlyExtensions(readOnly)),

    slot(
      "wrapping",
      wrapLines ? EditorView.lineWrapping : [],
    ),

    slot(
      "diff",
      compareMode && diffOverlay
        ? createDiffOverlayTheme(diffColors)
        : [],
    ),

    // MD Editor addition: placeholder text while the document is empty.
    slot(
      "placeholder",
      placeholderText ? placeholder(String(placeholderText)) : [],
    ),

    typeof onChange === "function"
      ? EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          onChange({
            // lazy: toJSON() copies inserted text, which is costly for a multi-MB setValue()
            get changes() {
              return update.changes.toJSON();
            },
            documentLength: update.state.doc.length,
            programmatic: update.transactions.some((tr) => tr.annotation(programmaticChange) === true),
            update,
          });
        })
      : [],

    // MD Editor addition: caret/selection changes, including moves that do not edit the text.
    typeof onSelectionChange === "function"
      ? EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) onSelectionChange(update);
        })
      : [],

    typeof onSearchCountChange === "function" && searchEnabled
      ? EditorView.updateListener.of((update) => {
          let changed = update.docChanged;
          try {
            const prev = getSearchQuery(update.startState);
            const next = getSearchQuery(update.state);
            if (!prev.eq(next)) changed = true;
          } catch (e) {
            // search state may not be initialized yet
          }
          if (!changed) return;
          try {
            onSearchCountChange(countSearchMatches(update.view));
          } catch (e) {}
        })
      : [],

    ...toExtensionArray(extensions),
  ];
}

/**
 * Create a normal editor.
 *
 * `syntaxHighlighting: false` disables built-in syntax coloring
 * while keeping language parsing available.
 *
 * `theme` accepts "oneDark", "none", a custom extension, or an array.
 */
export function createEditor({
  parent,
  doc = "",
  filename = "",
  language,

  lineNumbers: initialLineNumbers = true,
  readOnly: initialReadOnly = false,
  syntaxHighlighting: initialSyntaxHighlighting = true,
  theme = "oneDark",
  lineWrapping: initialLineWrapping = false,
  lean: initialLean = false,
  placeholder: initialPlaceholder = "",   // MD Editor addition

  extensions = [],
  ...featureOptions
} = {}) {
  if (!parent) {
    throw new Error("createEditor requires a parent element.");
  }

  let currentLanguage = language || detectLanguage(filename);
  let currentLineNumbers = Boolean(initialLineNumbers);
  let currentReadOnly = Boolean(initialReadOnly);
  let currentSyntaxHighlighting = Boolean(initialSyntaxHighlighting);
  let currentTheme = theme;
  let currentLineWrapping = Boolean(initialLineWrapping);
  let currentLean = Boolean(initialLean);
  let currentPlaceholder = initialPlaceholder;   // MD Editor addition

  const compartments = createCompartments();

  const getConfig = () => ({
    ...featureOptions,
    language: currentLanguage,
    lineNumbers: currentLineNumbers,
    readOnly: currentReadOnly,
    syntaxHighlighting: currentSyntaxHighlighting,
    theme: currentTheme,
    lineWrapping: currentLineWrapping,
    lean: currentLean,
    placeholder: currentPlaceholder,   // MD Editor addition
    extensions,
  });

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: String(doc),
      extensions: buildEditorExtensions(getConfig(), compartments),
    }),
  });

  function setLanguage(name, newFilename = "") {
    currentLanguage = name || detectLanguage(newFilename);

    view.dispatch({
      effects: compartments.language.reconfigure(
        languageExtension(currentLanguage, {
          highlight: currentSyntaxHighlighting,
        }),
      ),
    });

    return currentLanguage;
  }

  function setSyntaxHighlighting(enabled) {
    currentSyntaxHighlighting = Boolean(enabled);

    view.dispatch({
      effects: [
        compartments.syntax.reconfigure(
          currentSyntaxHighlighting
            ? syntaxHighlighting(defaultHighlightStyle, {
                fallback: true,
              })
            : [],
        ),

        compartments.theme.reconfigure(
          resolveTheme(currentTheme, currentSyntaxHighlighting),
        ),

        compartments.language.reconfigure(
          languageExtension(currentLanguage, {
            highlight: currentSyntaxHighlighting,
          }),
        ),
      ],
    });
  }

  function setReadOnly(enabled) {
    currentReadOnly = Boolean(enabled);

    view.dispatch({
      effects: compartments.readOnly.reconfigure(
        readOnlyExtensions(currentReadOnly),
      ),
    });
  }

  function setTheme(nextTheme) {
    currentTheme = nextTheme;

    view.dispatch({
      effects: compartments.theme.reconfigure(
        resolveTheme(currentTheme, currentSyntaxHighlighting),
      ),
    });
  }

  function setLineNumbers(enabled) {
    currentLineNumbers = Boolean(enabled);

    view.dispatch({
      effects: compartments.gutter.reconfigure(
        currentLineNumbers
          ? gutterExt(!currentLean && (featureOptions.activeLineGutter ?? true))
          : [],
      ),
    });
  }

  function setLineWrapping(enabled) {
    currentLineWrapping = Boolean(enabled) && !currentLean;

    view.dispatch({
      effects: compartments.wrapping.reconfigure(
        currentLineWrapping ? EditorView.lineWrapping : [],
      ),
    });
  }

  // MD Editor addition: text shown while the document is empty ("" disables it).
  function setPlaceholder(text) {
    currentPlaceholder = text;

    view.dispatch({
      effects: compartments.placeholder.reconfigure(
        currentPlaceholder ? placeholder(String(currentPlaceholder)) : [],
      ),
    });
  }

  return {
    view,

    get language() {
      return currentLanguage;
    },

    getValue() {
      return view.state.doc.toString();
    },

    // Search helpers.
    getSearchQuery() {
      try {
        return getSearchQuery(view.state);
      } catch (e) {
        return null;
      }
    },

    countSearchMatches() {
      return countSearchMatches(view);
    },

    // Replaces the text but keeps the undo history. onChange still fires, with programmatic: true.
    setValue(text, newFilename) {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: String(text),
        },
        selection: { anchor: 0 },
        annotations: programmaticChange.of(true),
      });

      if (newFilename !== undefined) {
        setLanguage(null, newFilename);
      }
    },

    // Serializes document + selection + undo/redo history. Returns null when there is nothing to
    // undo or redo. MD Editor.app caches this with the tab's draft so unloading a tab (Max loaded
    // tabs) can restore its history later.
    getStateJSON() {
      if (undoDepth(view.state) === 0 && redoDepth(view.state) === 0) return null;
      return JSON.stringify(view.state.toJSON({ history: historyField }));
    },

    // Restores a state produced by getStateJSON(). Extension configuration (theme, language,
    // compartments) stays local, so the current settings still apply.
    setStateJSON(json) {
      view.setState(
        EditorState.fromJSON(
          JSON.parse(json),
          { extensions: buildEditorExtensions(getConfig(), compartments) },
          { history: historyField },
        ),
      );
    },

    // Opens a different document: fresh state, fresh undo history, language re-detected from the
    // filename, and NO onChange call (use this for tab switches / opening files / boot restore).
    // `options` may override lean mode, language, syntax highlighting and wrapping for this document.
    loadDocument(text, newFilename = "", options = {}) {
      if (options.lean !== undefined) currentLean = Boolean(options.lean);
      if (options.syntaxHighlighting !== undefined) currentSyntaxHighlighting = Boolean(options.syntaxHighlighting);
      if (options.lineWrapping !== undefined) currentLineWrapping = Boolean(options.lineWrapping);
      const explicitLanguage = Object.prototype.hasOwnProperty.call(options, "language");
      currentLanguage = explicitLanguage
        ? (options.language || "text")
        : (language || detectLanguage(newFilename));
      view.setState(
        EditorState.create({
          doc: String(text),
          extensions: buildEditorExtensions(getConfig(), compartments),
        }),
      );
      return currentLanguage;
    },

    undo: () => undo(view),
    redo: () => redo(view),

    setLanguage,
    setSyntaxHighlighting,
    setReadOnly,
    setTheme,
    setLineNumbers,
    setLineWrapping,
    setPlaceholder,   // MD Editor addition

    focus() {
      view.focus();
    },

    destroy() {
      view.destroy();
    },
  };
}

// Base URL of this bundle. The test build is an ES module, but the production
// bundle is a classic IIFE, where `import.meta` is empty -- fall back to the
// script element that is currently executing so the worker resolves next to
// the bundle in both builds.
const bundleUrl = (() => {
  try {
    if (import.meta.url) return import.meta.url;
  } catch (error) {
    // `import.meta` is not available in classic scripts.
  }
  if (typeof document !== "undefined" && document.currentScript) {
    return document.currentScript.src;
  }
  if (typeof location !== "undefined") return location.href;
  return "";
})();

let pendingDiff = null;

function cancelPendingDiff() {
  const pending = pendingDiff;
  if (!pending) return;
  pendingDiff = null;
  pending.cancel();
}

/**
 * Cancel the in-flight `computeDiff()` call, if there is one. Its promise is
 * rejected with a `DOMException` named `"AbortError"`.
 */
export function cancelDiff() {
  cancelPendingDiff();
}

/**
 * Build `Change` instances from plain `[fromA, toA, fromB, toB]` quadruples — the shape the
 * MD Editor helper's /api/doc/diff returns — for `createCompareView({ changes })`.
 * MD Editor addition.
 */
export function diffChanges(pairs) {
  return (pairs || []).map(([fromA, toA, fromB, toB]) => new Change(fromA, toA, fromB, toB));
}

/**
 * Compute a diff between two documents in a Web Worker.
 *
 * Only the most recent call is kept. Starting a new call, or calling
 * `cancelDiff()`, terminates the previous worker and rejects its promise
 * with a `DOMException` named `"AbortError"`.
 *
 * @param {string} original
 * @param {string} modified
 * @param {{ scanLimit?: number, timeoutMs?: number }} [options]
 * @returns {Promise<Change[]>}
 */
export function computeDiff(
  original,
  modified,
  { scanLimit = 500, timeoutMs = 60000 } = {},
) {
  cancelPendingDiff();

  const a = String(original);
  const b = String(modified);

  return new Promise((resolve, reject) => {
    let worker = null;
    let blobUrl = "";
    let blobTried = false;
    let settled = false;
    let timer = 0;

    const cleanupWorker = () => {
      if (worker) {
        try { worker.terminate(); } catch (e) { /* already gone */ }
        worker = null;
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = "";
      }
    };

    const pending = {
      cancel() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupWorker();
        reject(new DOMException("Diff cancelled", "AbortError"));
      },
    };

    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupWorker();
      if (pendingDiff === pending) pendingDiff = null;
      settle(value);
    };

    const onMessage = (event) => {
      const data = event.data;
      if (!data || typeof data !== "object") {
        finish(reject, new Error("Invalid diff worker response"));
        return;
      }
      if (data.error != null) {
        finish(reject, new Error(String(data.error)));
        return;
      }
      try {
        const changes = (data.changes || []).map(
          ([fromA, toA, fromB, toB]) => new Change(fromA, toA, fromB, toB),
        );
        finish(resolve, changes);
      } catch (error) {
        finish(reject, error);
      }
    };

    const attach = (next) => {
      if (settled) {
        try { next.terminate(); } catch (e) { /* ignore */ }
        return;
      }
      worker = next;
      worker.onmessage = onMessage;
      worker.onerror = () => {
        if (settled) return;
        // A Worker URL on the app's custom scheme can be refused by WebKit. Retry once from a
        // Blob URL built from the same worker source; if that fails too, report the error.
        if (!blobTried) {
          blobTried = true;
          startBlob();
          return;
        }
        finish(reject, new Error("Diff worker error"));
      };
      try {
        worker.postMessage({ a, b, scanLimit });
      } catch (error) {
        finish(reject, error);
      }
    };

    const startBlob = () => {
      cleanupWorker();
      const url = new URL("cm-diff-worker.js", bundleUrl);
      fetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(`Diff worker ${r.status}`);
          return r.text();
        })
        .then((source) => {
          if (settled) return;
          blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
          attach(new Worker(blobUrl));
        })
        .catch((error) => finish(reject, error));
    };

    pendingDiff = pending;

    timer = setTimeout(() => {
      finish(reject, new Error("DIFF_TIMEOUT"));
    }, timeoutMs);

    try {
      attach(new Worker(new URL("cm-diff-worker.js", bundleUrl)));
    } catch (error) {
      blobTried = true;
      startBlob();
    }
  });
}

/**
 * Creates a real side-by-side diff view.
 *
 * Original document: left side (A).
 * Modified document: right side (B).
 *
 * Syntax highlighting and editing features are disabled by default
 * to keep comparison mode focused on the diff.
 *
 * Pass `changes` (from `computeDiff(original, modified)`) to reuse a diff
 * computed in a worker instead of running the initial diff synchronously.
 * If `diffConfig.override` is also supplied, the precomputed `changes` still
 * win for the initial build; keeping them consistent with that override is
 * the caller's responsibility.
 */
export function createCompareView({
  parent,
  original = "",
  modified = "",
  filename = "",
  language,

  // FIX 3: per-side language detection (falls back to `filename` / `language`
  // when only the shared versions are provided).
  filenameOriginal,
  filenameModified,
  languageOriginal,
  languageModified,

  lineNumbers: initialLineNumbers = true,
  syntaxHighlighting: initialSyntaxHighlighting = false,
  theme = "oneDark",
  lineWrapping: initialLineWrapping = false,

  readOnly = true,
  readOnlyOriginal = readOnly,
  readOnlyModified = readOnly,

  // "a-b": original left, modified right. "b-a": modified (your edits) left, original (disk) right.
  orientation = "a-b",

  highlightChanges = true,
  gutter = true,
  collapseUnchanged = { margin: 3, minSize: 4 },
  diffConfig = { scanLimit: 500 },
  changes,

  diffOverlay = true,
  diffColors = {},

  extensionsOriginal = [],
  extensionsModified = [],

  // MD Editor addition: forwarded to the EDITABLE (modified) pane, so the app's Tab handling
  // (2-space indent, native writing-suggestion fallthrough) and its key bindings (Mod-b/i/k/e,
  // Enter list continuation) behave exactly like the main editor while comparing.
  nativeTab,
  keybindings = [],

  onOriginalChange,
  onModifiedChange,
  onSelectionChange,
  onLinkClick,

  folding = false,
  bracketMatching: enableBracketMatching = false,
  closeBrackets: enableCloseBrackets = false,
  autocompletion: enableAutocompletion = false,
  search: enableSearch = false,
  history: enableHistory = false,
  activeLine = false,
  activeLineGutter = false,
  selectionMatches = false,
  rectangularSelection: enableRectangularSelection = false,
  crosshairCursor: enableCrosshairCursor = false,
} = {}) {
  if (!parent) {
    throw new Error("createCompareView requires a parent element.");
  }

  const resolvedFilenameOriginal = filenameOriginal ?? filename;
  const resolvedFilenameModified = filenameModified ?? filename;

  let currentLanguageOriginal =
    languageOriginal ?? language ?? detectLanguage(resolvedFilenameOriginal);
  let currentLanguageModified =
    languageModified ?? language ?? detectLanguage(resolvedFilenameModified);

  let currentLineNumbers = Boolean(initialLineNumbers);
  let currentSyntaxHighlighting = Boolean(initialSyntaxHighlighting);
  let currentTheme = theme;
  let currentLineWrapping = Boolean(initialLineWrapping);
  let currentDiffOverlay = Boolean(diffOverlay);
  let currentDiffColors = diffColors;

  const primedOriginal = String(original);
  const primedModified = String(modified);

  // Optional precomputed diff. Only this path adds the one-shot override and
  // the 50 ms fallback timeout; without `changes`, diff behavior is unchanged.
  let compareDiffConfig = {
    scanLimit: 500,
    ...(diffConfig || {}),
  };

  if (changes != null) {
    const mergedDiffConfig = {
      scanLimit: 500,
      timeout: 50,
      ...(diffConfig || {}),
    };
    const userOverride = mergedDiffConfig.override;
    let primed = true;

    const override = (a, b) => {
      if (
        primed &&
        a.length === primedOriginal.length &&
        b.length === primedModified.length &&
        a === primedOriginal &&
        b === primedModified
      ) {
        primed = false;
        // MergeView's presentable-diff pass mutates the array it receives,
        // so hand it a copy to keep the caller's precomputed diff intact.
        return changes.slice();
      }

      if (a.length + b.length > 200000) {
        console.warn(
          `[compare] synchronous diff on ${a.length + b.length} chars`,
        );
      }

      if (typeof userOverride === "function") return userOverride(a, b);

      return mergeDiff(a, b, {
        scanLimit: mergedDiffConfig.scanLimit,
        timeout: mergedDiffConfig.timeout,
      });
    };

    compareDiffConfig = { ...mergedDiffConfig, override };
  }

  // FIX 2: track the full merge configuration so reconfigure() always
  // forwards every option. `diffConfig` is intentionally omitted here,
  // so toggle changes never rebuild the underlying diff.
  let currentMergeConfig = {
    highlightChanges: Boolean(highlightChanges),
    gutter: Boolean(gutter),
    collapseUnchanged:
      collapseUnchanged === false ? undefined : collapseUnchanged,
  };

  const originalCompartments = createCompartments();
  const modifiedCompartments = createCompartments();

  const paneOptions = {
    lineNumbers: currentLineNumbers,
    syntaxHighlighting: currentSyntaxHighlighting,
    theme: currentTheme,
    lineWrapping: currentLineWrapping,

    folding,
    bracketMatching: enableBracketMatching,
    closeBrackets: enableCloseBrackets,
    autocompletion: enableAutocompletion,
    search: enableSearch,
    history: enableHistory,

    activeLine,
    activeLineGutter,
    selectionMatches,
    rectangularSelection: enableRectangularSelection,
    crosshairCursor: enableCrosshairCursor,

    compareMode: true,
    diffOverlay: currentDiffOverlay,
    diffColors: currentDiffColors,
    onLinkClick,
  };

  const view = new MergeView({
    a: {
      doc: primedOriginal,
      extensions: buildEditorExtensions(
        {
          ...paneOptions,
          // FIX 3: side A uses its own language.
          language: currentLanguageOriginal,
          readOnly: readOnlyOriginal,
          extensions: extensionsOriginal,
          onChange: onOriginalChange,
        },
        originalCompartments,
      ),
    },

    b: {
      doc: primedModified,
      extensions: buildEditorExtensions(
        {
          ...paneOptions,
          // FIX 3: side B uses its own language.
          language: currentLanguageModified,
          readOnly: readOnlyModified,
          extensions: extensionsModified,
          onChange: onModifiedChange,
          onSelectionChange,
          // MD Editor addition: same Tab/keybinding behavior as the main editor.
          nativeTab,
          keybindings,
        },
        modifiedCompartments,
      ),
    },

    parent,
    orientation,
    highlightChanges: currentMergeConfig.highlightChanges,
    gutter: currentMergeConfig.gutter,
    collapseUnchanged: currentMergeConfig.collapseUnchanged,
    diffConfig: compareDiffConfig,
  });

  view.dom.classList.add("cm-custom-compare-view");
  view.dom.style.width = "100%";
  view.dom.style.height = "100%";
  view.dom.style.minHeight = "0";
  view.dom.style.overflow = "auto";

  function reconfigureBoth(compartmentName, extensionFactory) {
    view.a.dispatch({
      effects: originalCompartments[compartmentName].reconfigure(
        extensionFactory(),
      ),
    });

    view.b.dispatch({
      effects: modifiedCompartments[compartmentName].reconfigure(
        extensionFactory(),
      ),
    });
  }

  function applyMergeConfig() {
    view.reconfigure(currentMergeConfig);
  }

  function setLanguage(name, newFilename = "") {
    const lang = name || detectLanguage(newFilename || resolvedFilenameOriginal);
    currentLanguageOriginal = lang;
    currentLanguageModified = lang;

    reconfigureBoth("language", () =>
      languageExtension(lang, {
        highlight: currentSyntaxHighlighting,
      }),
    );

    return lang;
  }

  // FIX 3: per-side language setters.
  function setLanguageOriginal(name, newFilename = "") {
    currentLanguageOriginal =
      name || detectLanguage(newFilename || resolvedFilenameOriginal);

    view.a.dispatch({
      effects: originalCompartments.language.reconfigure(
        languageExtension(currentLanguageOriginal, {
          highlight: currentSyntaxHighlighting,
        }),
      ),
    });

    return currentLanguageOriginal;
  }

  function setLanguageModified(name, newFilename = "") {
    currentLanguageModified =
      name || detectLanguage(newFilename || resolvedFilenameModified);

    view.b.dispatch({
      effects: modifiedCompartments.language.reconfigure(
        languageExtension(currentLanguageModified, {
          highlight: currentSyntaxHighlighting,
        }),
      ),
    });

    return currentLanguageModified;
  }

  function setSyntaxHighlighting(enabled) {
    currentSyntaxHighlighting = Boolean(enabled);

    const syntaxExtension = () =>
      currentSyntaxHighlighting
        ? syntaxHighlighting(defaultHighlightStyle, {
            fallback: true,
          })
        : [];

    reconfigureBoth("syntax", syntaxExtension);

    reconfigureBoth("theme", () =>
      resolveTheme(currentTheme, currentSyntaxHighlighting),
    );

    // FIX 3: reconfigure each side with its own language.
    view.a.dispatch({
      effects: originalCompartments.language.reconfigure(
        languageExtension(currentLanguageOriginal, {
          highlight: currentSyntaxHighlighting,
        }),
      ),
    });
    view.b.dispatch({
      effects: modifiedCompartments.language.reconfigure(
        languageExtension(currentLanguageModified, {
          highlight: currentSyntaxHighlighting,
        }),
      ),
    });
  }

  function setTheme(nextTheme) {
    currentTheme = nextTheme;

    reconfigureBoth("theme", () =>
      resolveTheme(currentTheme, currentSyntaxHighlighting),
    );
  }

  function setLineNumbers(enabled) {
    currentLineNumbers = Boolean(enabled);

    reconfigureBoth("gutter", () =>
      currentLineNumbers ? gutterExt(activeLineGutter) : [],
    );
  }

  function setLineWrapping(enabled) {
    currentLineWrapping = Boolean(enabled);

    reconfigureBoth("wrapping", () =>
      currentLineWrapping ? EditorView.lineWrapping : [],
    );
  }

  function setReadOnly(side, enabled) {
    const originalSide = side === "original" || side === "a";
    const modifiedSide = side === "modified" || side === "b";

    if (!originalSide && !modifiedSide) {
      throw new TypeError(
        'side must be "original", "modified", "a", or "b".',
      );
    }

    const targetView = originalSide ? view.a : view.b;
    const targetCompartments = originalSide
      ? originalCompartments
      : modifiedCompartments;

    targetView.dispatch({
      effects: targetCompartments.readOnly.reconfigure(
        readOnlyExtensions(Boolean(enabled)),
      ),
    });
  }

  function setDiffColors(colors = {}) {
    currentDiffColors = colors;

    reconfigureBoth("diff", () =>
      currentDiffOverlay ? createDiffOverlayTheme(currentDiffColors) : [],
    );
  }

  return {
    view,

    get chunks() {
      return view.chunks;
    },

    getOriginalValue() {
      return view.a.state.doc.toString();
    },

    getModifiedValue() {
      return view.b.state.doc.toString();
    },

    countSearchMatchesOriginal() {
      return countSearchMatches(view.a);
    },

    countSearchMatchesModified() {
      return countSearchMatches(view.b);
    },

    /**
     * Replace the original document.
     *
     * Note: replacing a large document triggers a synchronous full diff.
     * For large reloads, rebuild the view via `computeDiff()` and
     * `createCompareView({ changes })` instead.
     */
    setOriginalValue(text) {
      view.a.dispatch({
        changes: {
          from: 0,
          to: view.a.state.doc.length,
          insert: String(text),
        },
        annotations: programmaticChange.of(true),
      });
    },

    /**
     * Replace the modified document.
     *
     * Note: replacing a large document triggers a synchronous full diff.
     * For large reloads, rebuild the view via `computeDiff()` and
     * `createCompareView({ changes })` instead.
     */
    setModifiedValue(text) {
      view.b.dispatch({
        changes: {
          from: 0,
          to: view.b.state.doc.length,
          insert: String(text),
        },
        annotations: programmaticChange.of(true),
      });
    },

    setLanguage,
    setLanguageOriginal,     // FIX 3
    setLanguageModified,     // FIX 3
    setSyntaxHighlighting,
    setTheme,
    setLineNumbers,
    setLineWrapping,
    setReadOnly,
    setDiffColors,

    // FIX 2: each setter now updates the tracked config and forwards
    // the whole thing, so toggling one option doesn't reset the others.
    setDiffHighlighting(enabled) {
      currentMergeConfig = {
        ...currentMergeConfig,
        highlightChanges: Boolean(enabled),
      };
      applyMergeConfig();
    },

    setDiffGutter(enabled) {
      currentMergeConfig = {
        ...currentMergeConfig,
        gutter: Boolean(enabled),
      };
      applyMergeConfig();
    },

    setCollapseUnchanged(config) {
      currentMergeConfig = {
        ...currentMergeConfig,
        collapseUnchanged: config === false ? undefined : config,
      };
      applyMergeConfig();
    },

    focusModified() {
      view.b.focus();
    },

    focusOriginal() {
      view.a.focus();
    },

    destroy() {
      view.destroy();
    },
  };
}

export {
  LANGUAGES,
  detectLanguage,
  languageExtension,
  logLanguage,
  countSearchMatches,
  isInFencedCode,
};

export const languageNames = () => Object.keys(LANGUAGES);