//! Syntax colouring for the editor, the preview code blocks and the Compare view.
//!
//! This replaces the JavaScript Prism pass. Three rules drive the design:
//!
//! 1. **Same look.** syntaxmate only tokenizes (TextMate scopes, no themes). Every token is mapped
//!    to the Prism class names the stylesheet already colours (`token keyword`, `token string`, ...),
//!    so `style.css`, the light/dark palette and `EXPORT_CSS` stay exactly as they were.
//! 2. **Only the edited part is coloured again.** A document is a list of lines; for every line the
//!    tokenizer state at its start is remembered. An edit re-colours the changed lines, then walks
//!    forward only while the state at a line start differs from the remembered one (opening a block
//!    comment, for example) and stops at the first line where it is the same again.
//! 3. **Nothing heavy on the UI side.** Everything runs here, on a blocking thread, behind a
//!    one-job-at-a-time gate (see `api.rs`).
//!
//! Two modes share the same machinery:
//! * `Code`: a whole file in one language (a `.rs`, `.json`, ... tab). One tokenizer for the file.
//! * `Md`: the Markdown editor overlay (headings, bold, links, quotes, ...) with fenced code blocks
//!   coloured by their own language. This is a port of the old `lineMd` / `inlineMd` /
//!   `highlightChunks` functions.
use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use syntaxmate::{Catalog, PreparedLanguage, Tokenizer, TokenizerOptions, TokenizerState};

/// Hard limits. They protect the helper, they are not tuned for speed.
const MAX_DOC_BYTES: usize = 4 * 1024 * 1024;
const MAX_SESSIONS: usize = 8;
/// A source line longer than this is shown uncoloured (regexes on a minified line would crawl).
const MAX_LINE_BYTES: usize = 16 * 1024;

/* ===================================================================================================
   Language names
=================================================================================================== */

fn catalog() -> &'static Catalog {
    static C: OnceLock<Catalog> = OnceLock::new();
    C.get_or_init(Catalog::bundled)
}

/// Files / fence tags that are coloured as ANOTHER language: language -> names (file extensions or fence tags).
/// Edit this table to change it. `("bash", &["toml", "xml"])` means: .toml and .xml files, and ```toml / ```xml
/// fences, are coloured like bash.
static CONVERT_AS: &[(&str, &[&str])] = &[("bash", &["toml", "xml"])];

/// Turns anything the page can send (a Prism name such as `markup`, a fence tag such as `rs` or `yml`,
/// a file extension) into a syntaxmate language id (or `log`, which is coloured by tailspin, see `logs.rs`).
/// `None` = no colouring for it. The `CONVERT_AS` table is applied first.
pub fn resolve_lang(raw: &str) -> Option<String> {
    let t = raw.trim().to_ascii_lowercase();
    match CONVERT_AS.iter().find(|(_, names)| names.contains(&t.as_str())) {
        Some((target, _)) => resolve_plain(target),
        None => resolve_plain(&t),
    }
}

fn resolve_plain(raw: &str) -> Option<String> {
    let t = raw.trim().to_ascii_lowercase();
    let special = match t.as_str() {
        "" | "text" | "txt" | "plain" | "plaintext" | "none" | "nohighlight" => return None,
        "log" | "logs" => return Some("log".to_owned()),
        "markup" | "html" | "htm" | "xhtml" => "html",
        "xml" | "svg" | "xsl" | "xslt" | "plist" => "xml",
        "bash" | "sh" | "zsh" | "shell" | "console" | "shellscript" => "shellscript",
        "js" | "mjs" | "cjs" => "javascript",
        "ts" | "mts" | "cts" => "typescript",
        "kt" | "kts" => "kotlin",
        "rs" => "rust",
        "py" | "pyw" => "python",
        "yml" => "yaml",
        "patch" => "diff",
        "golang" => "go",
        "h" => "c",
        "md" | "mdown" => "markdown",
        "psql" | "pgsql" | "plpgsql" | "mysql" | "sqlite" | "tsql" => "sql",
        other => other,
    };
    catalog().canonical_language(special).map(str::to_owned)
}

fn prepared(lang: &str) -> Option<Arc<PreparedLanguage>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<PreparedLanguage>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut g = cache.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = g.get(lang) {
        return Some(p.clone());
    }
    let p = Arc::new(PreparedLanguage::from_catalog(catalog(), lang).ok()?);
    g.insert(lang.to_owned(), p.clone());
    Some(p)
}

fn new_tokenizer(lang: &str) -> Option<Tokenizer> {
    let p = prepared(lang)?;
    Some(p.tokenizer(TokenizerOptions {
        max_line_bytes: MAX_LINE_BYTES,
        // we keep every line's HTML ourselves, so the tokenizer's own line cache can stay small
        line_cache_entries: 256,
    }))
}

/* ===================================================================================================
   TextMate scopes -> the Prism class names the stylesheet knows
=================================================================================================== */

/// Class for ONE scope name, or `None` when this scope says nothing (the next outer scope is asked).
fn class_of(s: &str) -> Option<&'static str> {
    let p = |x: &str| s.starts_with(x);
    if p("comment") || p("punctuation.definition.comment") {
        return Some("comment");
    }
    if p("string.regexp") || p("constant.regexp") || s.contains(".regexp") {
        return Some("regex");
    }
    if p("constant.character.escape") || p("constant.other.placeholder") || p("constant.character.format") || p("punctuation.definition.entity") {
        return None; // keep the colour of the surrounding string
    }
    if p("constant.character.entity") {
        return Some("entity");
    }
    if p("lifetime") || s.contains(".lifetime") {
        return Some("label");
    }
    if p("storage.type.annotation") || p("entity.name.type.annotation") || p("punctuation.definition.annotation") || p("meta.annotation") || p("meta.declaration.annotation") || p("entity.name.function.decorator") || p("meta.decorator") || p("punctuation.decorator") {
        return Some("annotation");
    }
    if p("constant.other.color") || p("punctuation.definition.constant") {
        return Some("number");
    }
    if p("string.other.link") || p("markup.underline.link") {
        return Some("url");
    }
    if p("support.type.property-name") || p("punctuation.support.type.property-name") {
        return Some("property");
    }
    if p("markup.inline.raw") || p("markup.raw") || p("markup.fenced_code") {
        return Some("string");
    }
    if p("string") || p("punctuation.definition.string") {
        return Some("string");
    }
    if p("constant.numeric") {
        return Some("number");
    }
    if p("constant.language.boolean") || p("constant.language.true") || p("constant.language.false") {
        return Some("boolean");
    }
    if p("constant.language") {
        return Some("keyword");
    }
    if p("constant.other.symbol") {
        return Some("symbol");
    }
    if p("support.constant") || p("constant") || p("variable.other.constant") {
        return Some("constant");
    }
    if p("meta.preprocessor") || p("keyword.control.directive") || p("keyword.other.preprocessor") || p("keyword.control.import.include") {
        return Some("directive");
    }
    if p("keyword.other.unit") {
        return Some("number");
    }
    if p("keyword.operator") {
        // word-like operators (`typeof`, `in`, `and`) read as keywords in Prism
        const WORDY: [&str; 9] = [
            "keyword.operator.expression", "keyword.operator.new", "keyword.operator.word", "keyword.operator.delete",
            "keyword.operator.typeof", "keyword.operator.instanceof", "keyword.operator.sizeof", "keyword.operator.wordlike",
            "keyword.operator.logical.python",
        ];
        return Some(if WORDY.iter().any(|w| s.starts_with(w)) { "keyword" } else { "operator" });
    }
    if p("keyword") || p("storage") || p("variable.language") {
        return Some("keyword");
    }
    if p("entity.name.function") && s.contains("macro") || p("support.macro") || p("entity.name.macro") {
        return Some("macro");
    }
    if p("support.function.builtin") || p("support.function.magic") || p("support.variable") {
        return Some("builtin");
    }
    if p("entity.name.function") || p("support.function") {
        return Some("function");
    }
    if p("support.type.property-name") || p("punctuation.support.type.property-name") || p("meta.object-literal.key") || p("variable.other.property") || p("variable.other.object.property") || p("entity.name.tag.yaml") || p("entity.name.tag.toml") {
        return Some("property");
    }
    if p("support.type.primitive") || p("support.type.builtin") || p("entity.name.type.primitive") {
        return Some("builtin");
    }
    if p("entity.name.type") || p("entity.name.class") || p("entity.name.namespace") || p("entity.name.module") || p("entity.other.inherited-class") || p("support.class") || p("support.type") {
        return Some("class-name");
    }
    if p("entity.name.tag") {
        return Some("tag");
    }
    if p("entity.other.attribute-name") {
        return Some("attr-name");
    }
    if p("entity.name.label") || p("entity.name.lifetime") {
        return Some("label");
    }
    if p("markup.heading") || p("markup.changed") {
        return Some("important");
    }
    if p("entity.name.section") {
        return Some("class-name");
    }
    if p("markup.bold") {
        return Some("bold");
    }
    if p("markup.italic") {
        return Some("italic");
    }
    if p("markup.inserted") {
        return Some("inserted");
    }
    if p("markup.deleted") {
        return Some("deleted");
    }
    if p("meta.diff.range") || p("meta.diff.header") {
        return Some("coord");
    }
    if p("punctuation.definition.variable") || p("variable.other.normal") || p("variable.other.bracket") || p("variable.other.special") || p("variable.other.positional") {
        return Some("variable");
    }
    if p("punctuation.definition.template-expression") || p("punctuation.section.embedded") {
        return Some("interpolation-punctuation");
    }
    if p("punctuation") {
        return Some("punctuation");
    }
    None
}

/// Class for a whole scope stack (outermost first). The innermost scope that has a class wins.
fn class_of_stack(stack: &[&str]) -> Option<&'static str> {
    if stack.iter().any(|o| o.starts_with("meta.attribute.rust")) {
        return Some("attribute"); // `#[derive(Debug)]` is one coloured piece, like Prism's `attribute`
    }
    for s in stack.iter().rev() {
        if let Some(c) = class_of(s) {
            // quoted values inside a tag are Prism's `attr-value`
            if c == "string" && stack.iter().any(|o| o.starts_with("meta.tag") || o.starts_with("meta.attribute")) {
                return Some("attr-value");
            }
            return Some(c);
        }
    }
    None
}

/* ===================================================================================================
   HTML helpers
=================================================================================================== */

pub(crate) fn esc(s: &str, out: &mut String) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            c => out.push(c),
        }
    }
}

/// The palette variable (and its light-theme fallback, which is also what the exported HTML uses) for a token class.
fn token_color(cls: &str) -> Option<(&'static str, &'static str)> {
    Some(match cls {
        "comment" => ("--t-comment", "#7a8497"),
        "punctuation" => ("--t-punct", "#5b6577"),
        "property" | "tag" | "constant" | "symbol" => ("--t-prop", "#0a7c7c"),
        "boolean" | "number" => ("--t-num", "#b35900"),
        "selector" | "attr-name" | "string" | "char" | "builtin" => ("--t-str", "#1a7f37"),
        "operator" | "entity" | "url" | "interpolation-punctuation" | "coord" => ("--t-op", "#3b6ea5"),
        "atrule" | "attr-value" | "keyword" => ("--t-kw", "#8250df"),
        "function" | "class-name" => ("--t-fn", "#0b61c4"),
        "regex" | "important" | "variable" | "deleted" => ("--t-var", "#c4302b"),
        "macro" | "attribute" | "annotation" | "label" | "directive" => ("--t-meta", "#946a00"),
        "inserted" => ("--t-ins", "#1a7f37"),
        _ => return None,
    })
}

/// `<span class="token keyword" style="color:var(--t-kw,#8250df)">`: the colour is on the element itself, so it shows
/// whatever the page stylesheet does; the variables are the page's own palette, so light/dark still switch.
fn token_span(cls: &str, s: &str, out: &mut String) {
    out.push_str("<span class=\"token ");
    out.push_str(cls);
    out.push('"');
    if let Some((var, fallback)) = token_color(cls) {
        out.push_str(" style=\"color:var(");
        out.push_str(var);
        out.push(',');
        out.push_str(fallback);
        out.push_str(")\"");
    }
    out.push('>');
    esc(s, out);
    out.push_str("</span>");
}

fn span(cls: &str, s: &str, out: &mut String) {
    out.push_str("<span class=\"");
    out.push_str(cls);
    out.push_str("\">");
    esc(s, out);
    out.push_str("</span>");
}

/// JavaScript's `\s` (not Rust's `char::is_whitespace`, which also counts U+0085).
fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
        || ('\u{2000}'..='\u{200a}').contains(&c)
}

/* ===================================================================================================
   Code colouring (one line at a time, tokenizer state carried between lines)
=================================================================================================== */

fn code_line(tok: &mut Tokenizer, line: &str, state: &mut TokenizerState, buf: &mut Vec<syntaxmate::Token>, out: &mut String) {
    // The tokenizer leaves `state` untouched when it refuses a line (too long, control characters),
    // so the lines after it still colour normally.
    if line.len() >= MAX_LINE_BYTES || tok.tokenize_line_into(line, state, buf).is_err() {
        esc(line, out);
        return;
    }
    let mut pos = 0usize;
    let mut open: Option<(&'static str, usize)> = None; // class + start of the run being merged
    let mut stack: Vec<&str> = Vec::with_capacity(12);
    for t in buf.iter() {
        let r = t.range();
        if r.start < pos || r.end > line.len() || r.start >= r.end || !line.is_char_boundary(r.start) || !line.is_char_boundary(r.end) {
            continue; // never trust a range blindly: the text must come out exactly as it went in
        }
        stack.clear();
        stack.extend(t.scopes());
        let cls = class_of_stack(&stack);
        // flush the run when the class changes or a gap precedes this token
        let gap = r.start > pos;
        match (&open, cls) {
            (Some((oc, _)), Some(c)) if *oc == c && !gap => {} // same class, contiguous: keep merging
            _ => {
                if let Some((oc, st)) = open.take() {
                    token_span(oc, &line[st..pos], out);
                }
                if gap {
                    esc(&line[pos..r.start], out);
                }
                if let Some(c) = cls {
                    open = Some((c, r.start));
                }
            }
        }
        if cls.is_none() {
            esc(&line[r.start..r.end], out);
        }
        pos = r.end;
    }
    if let Some((oc, st)) = open.take() {
        token_span(oc, &line[st..pos], out);
    }
    if pos < line.len() {
        esc(&line[pos..], out);
    }
}

/* ===================================================================================================
   Markdown overlay (port of lineMd / inlineMd in the old highlight.js)
=================================================================================================== */

fn inline_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\s][^*\n]*\*|\[[^\]\n]*\]\([^)\n]*\)").expect("inline regex")
    })
}

fn inline_md(text: &str, out: &mut String) {
    let mut last = 0usize;
    for m in inline_re().find_iter(text) {
        let Ok(m) = m else { break }; // regex gave up (backtracking limit): the rest stays plain
        if m.end() == m.start() {
            continue;
        }
        esc(&text[last..m.start()], out);
        let t = m.as_str();
        let cls = if t.starts_with('`') {
            "md-code"
        } else if t.starts_with("**") || t.starts_with("__") {
            "md-bold"
        } else if t.starts_with('[') {
            "md-link"
        } else {
            "md-em"
        };
        span(cls, t, out);
        last = m.end();
    }
    esc(&text[last..], out);
}

struct MdRes {
    heading: Regex,
    hr: Regex,
    quote: Regex,
    list: Regex,
    table: Regex,
}

fn md_res() -> &'static MdRes {
    static R: OnceLock<MdRes> = OnceLock::new();
    R.get_or_init(|| MdRes {
        heading: Regex::new(r"^ {0,3}#{1,6}(\s|$)").unwrap(),
        hr: Regex::new(r"^ {0,3}([-*_])( ?\1){2,}\s*$").unwrap(),
        quote: Regex::new(r"^(\s*>+\s?)").unwrap(),
        list: Regex::new(r"^(\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s)?)").unwrap(),
        table: Regex::new(r"^\s*\|.*\|\s*$").unwrap(),
    })
}

fn line_md(line: &str, out: &mut String) {
    if line.len() > MAX_LINE_BYTES {
        esc(line, out);
        return;
    }
    let r = md_res();
    let t = |re: &Regex| re.is_match(line).unwrap_or(false);
    if t(&r.heading) {
        return span("md-h", line, out);
    }
    if t(&r.hr) {
        return span("md-hr", line, out);
    }
    if let Ok(Some(m)) = r.quote.find(line) {
        span("md-quote", m.as_str(), out);
        return inline_md(&line[m.end()..], out);
    }
    if let Ok(Some(m)) = r.list.find(line) {
        span("md-list", m.as_str(), out);
        return inline_md(&line[m.end()..], out);
    }
    if t(&r.table) {
        let mut first = true;
        for part in line.split('|') {
            if !first {
                span("md-table", "|", out);
            }
            first = false;
            inline_md(part, out);
        }
        return;
    }
    inline_md(line, out)
}

/// `^( {0,3})(`{3,}|~{3,})` -> (fence char, fence length, byte length of indent + fence)
fn fence_open(line: &str) -> Option<(u8, usize, usize)> {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() && i < 3 && b[i] == b' ' {
        i += 1;
    }
    let ch = *b.get(i)?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut j = i;
    while j < b.len() && b[j] == ch {
        j += 1;
    }
    if j - i < 3 {
        return None;
    }
    Some((ch, j - i, j))
}

/// Opening fence line: the fence itself and the language tag are coloured separately (as before).
fn fence_open_html(line: &str, prefix_len: usize, out: &mut String) {
    let rest = &line[prefix_len..];
    let sp = rest.len() - rest.trim_start_matches([' ', '\t']).len();
    let after_sp = &rest[sp..];
    let tag_end = after_sp.find(|c: char| js_space(c) || c == '`').unwrap_or(after_sp.len());
    out.push_str("<span class=\"md-fence\">");
    esc(&line[..prefix_len + sp], out);
    span("md-lang", &after_sp[..tag_end], out);
    esc(&after_sp[tag_end..], out);
    out.push_str("</span>");
}

/// `^ {0,3}<ch>{len,}\s*$`
fn fence_closes(line: &str, ch: u8, len: usize) -> bool {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() && i < 3 && b[i] == b' ' {
        i += 1;
    }
    let mut j = i;
    while j < b.len() && b[j] == ch {
        j += 1;
    }
    j - i >= len && line[j..].chars().all(js_space)
}

/// Info tag of an opening fence line (`js` in "```js title").
fn fence_tag(line: &str, prefix_len: usize) -> &str {
    let rest = line[prefix_len..].trim_start_matches([' ', '\t']);
    let end = rest.find(|c: char| js_space(c) || c == '`').unwrap_or(rest.len());
    &rest[..end]
}

/* ===================================================================================================
   Document: lines, per-line start states, per-line html
=================================================================================================== */

#[derive(Clone, PartialEq)]
enum LineState {
    /// Markdown outside a fence, or a file with no colouring.
    Out,
    /// Inside a code file: tokenizer state at the start of the line.
    Code(TokenizerState),
    /// Markdown inside a fenced block. `tok` is None when the fence language is unknown.
    Fence { ch: u8, len: usize, lang: Option<String>, tok: Option<TokenizerState> },
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Mode {
    Md,
    /// language id, or None = this file type has no colouring
    Code(Option<String>),
}

struct Doc {
    mode: Mode,
    lines: Vec<String>,
    html: Vec<String>,
    /// `starts[i]` = state at the start of line i; `starts[n]` = state after the last line.
    starts: Vec<LineState>,
    /// UTF-16 length of the whole text (what `String.length` is in the page); newlines included.
    utf16: usize,
    toks: HashMap<String, Tokenizer>,
    buf: Vec<syntaxmate::Token>,
    synced: bool,
}

fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

impl Doc {
    fn new(mode: Mode) -> Doc {
        let mut d = Doc { mode, lines: vec![String::new()], html: vec![String::new()], starts: Vec::new(), utf16: 0, toks: HashMap::new(), buf: Vec::new(), synced: false };
        let init = d.initial_state();
        d.starts = vec![init.clone(), init];
        d
    }

    fn initial_state(&mut self) -> LineState {
        match self.mode.clone() {
            Mode::Code(Some(lang)) => match self.tokenizer(&lang) {
                Some(t) => LineState::Code(t.initial_state()),
                None => LineState::Out,
            },
            _ => LineState::Out,
        }
    }

    fn tokenizer(&mut self, lang: &str) -> Option<&mut Tokenizer> {
        if lang == "log" {
            return None; // coloured by tailspin (logs.rs), not by a grammar
        }
        if !self.toks.contains_key(lang) {
            let t = new_tokenizer(lang)?;
            self.toks.insert(lang.to_owned(), t);
        }
        self.toks.get_mut(lang)
    }

    /// Colours one line. `state` goes in as the state at the line start and comes out as the state at the next start.
    fn step(&mut self, line: &str, state: &mut LineState, out: &mut String) {
        match (&self.mode, &mut *state) {
            (Mode::Code(Some(lang)), _) if lang == "log" => crate::logs::color_line(line, out),
            (Mode::Code(Some(lang)), LineState::Code(ts)) => {
                let lang = lang.clone();
                let mut buf = std::mem::take(&mut self.buf);
                match self.tokenizer(&lang) {
                    Some(tok) => code_line(tok, line, ts, &mut buf, out),
                    None => esc(line, out),
                }
                self.buf = buf;
            }
            (Mode::Md, LineState::Fence { ch, len, lang, tok }) => {
                if fence_closes(line, *ch, *len) {
                    span("md-fence", line, out);
                    *state = LineState::Out;
                    return;
                }
                if lang.as_deref() == Some("log") {
                    crate::logs::color_line(line, out);
                    return;
                }
                let lang = lang.clone();
                match (lang, tok) {
                    (Some(lang), Some(ts)) => {
                        let mut buf = std::mem::take(&mut self.buf);
                        match self.tokenizer(&lang) {
                            Some(t) => code_line(t, line, ts, &mut buf, out),
                            None => esc(line, out),
                        }
                        self.buf = buf;
                    }
                    _ => esc(line, out),
                }
            }
            (Mode::Md, LineState::Out) => {
                if let Some((ch, len, head)) = fence_open(line) {
                    let tag = fence_tag(line, head).to_ascii_lowercase();
                    let lang = resolve_lang(&tag);
                    let tok = lang.as_ref().and_then(|l| self.tokenizer(l).map(|t| t.initial_state()));
                    let lang = if tok.is_some() || lang.as_deref() == Some("log") { lang } else { None };
                    fence_open_html(line, head, out);
                    *state = LineState::Fence { ch, len, lang, tok };
                } else {
                    line_md(line, out);
                }
            }
            _ => esc(line, out),
        }
    }

    /// Replaces `removed` lines at `from` with `new_lines` and re-colours what has to change.
    /// Returns the index of the first re-coloured line and the lines `from_idx..` (contiguous).
    fn splice(&mut self, from: usize, removed: usize, new_lines: Vec<String>) -> (usize, Vec<String>) {
        let n_old = self.lines.len();
        let k = new_lines.len();
        debug_assert!(removed >= 1 && k >= 1 && from + removed <= n_old);

        for l in &self.lines[from..from + removed] {
            self.utf16 -= utf16_len(l);
        }
        self.utf16 += new_lines.iter().map(|l| utf16_len(l)).sum::<usize>();
        // newline count: (n_new - 1) vs (n_old - 1)
        self.utf16 = self.utf16 + k - removed;
        self.lines.splice(from..from + removed, new_lines);
        self.html.splice(from..from + removed, std::iter::repeat_with(String::new).take(k));
        // starts: keep [0..=from], k-1 placeholders, then the OLD states from the first untouched line on
        let tail: Vec<LineState> = self.starts[from + removed..].to_vec();
        self.starts.truncate(from + 1);
        let filler = self.starts[from].clone();
        self.starts.extend(std::iter::repeat_n(filler, k - 1));
        self.starts.extend(tail);
        debug_assert_eq!(self.starts.len(), self.lines.len() + 1);

        let n = self.lines.len();
        let mut state = self.starts[from].clone();
        let mut i = from;
        loop {
            let line = std::mem::take(&mut self.lines[i]);
            let mut out = String::with_capacity(line.len() + 16);
            self.step(&line, &mut state, &mut out);
            self.lines[i] = line;
            self.html[i] = out;
            // `state` is now the state at the start of line i + 1
            let next = i + 1;
            if next > from + k - 1 && self.starts[next] == state {
                break; // converged: everything after this line is exactly as it was
            }
            self.starts[next] = state.clone();
            if next >= n {
                break;
            }
            i = next;
        }
        (from, self.html[from..=i].to_vec())
    }
}

/* ===================================================================================================
   Sessions (one per open editor page)
=================================================================================================== */

#[derive(Default)]
struct Sessions {
    map: HashMap<String, Arc<Mutex<Doc>>>,
    /// least recently used first
    order: Vec<String>,
}

fn sessions() -> &'static Mutex<Sessions> {
    static S: OnceLock<Mutex<Sessions>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Sessions::default()))
}

fn session(id: &str, mode: &Mode) -> Arc<Mutex<Doc>> {
    let mut s = sessions().lock().unwrap_or_else(|e| e.into_inner());
    s.order.retain(|x| x != id);
    s.order.push(id.to_owned());
    while s.order.len() > MAX_SESSIONS {
        let old = s.order.remove(0);
        s.map.remove(&old);
    }
    s.map.entry(id.to_owned()).or_insert_with(|| Arc::new(Mutex::new(Doc::new(mode.clone())))).clone()
}

fn drop_session(id: &str) {
    let mut s = sessions().lock().unwrap_or_else(|e| e.into_inner());
    s.order.retain(|x| x != id);
    s.map.remove(id);
}

/// The page closed or switched file.
pub fn close(id: &str) {
    drop_session(id);
}

/* ===================================================================================================
   Requests / answers
=================================================================================================== */

#[derive(Deserialize)]
pub struct SyncReq {
    pub doc: String,
    /// "md" or "code"
    pub mode: String,
    /// language name for code mode (Prism name, fence tag or file extension)
    #[serde(default)]
    pub lang: Option<String>,
    /// first line that was replaced
    pub from: usize,
    /// how many old lines were replaced
    pub removed: usize,
    /// the new lines (at least one)
    pub lines: Vec<String>,
    /// total number of lines AFTER the edit, and the page's `text.length` AFTER the edit: a cheap check that both
    /// sides hold the same text. A mismatch makes the helper ask for the whole text again.
    pub n: usize,
    pub len: usize,
    /// start the session from scratch (the whole text is in `lines`)
    #[serde(default)]
    pub full: bool,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum SyncAns {
    Patch { ok: bool, from: usize, lines: Vec<String> },
    Resync { resync: bool },
    TooLarge { too_large: bool },
}

fn mode_of(mode: &str, lang: &Option<String>) -> Mode {
    if mode == "md" {
        Mode::Md
    } else {
        Mode::Code(lang.as_deref().and_then(resolve_lang))
    }
}

pub fn sync(req: SyncReq) -> SyncAns {
    let resync = || SyncAns::Resync { resync: true };
    if req.lines.is_empty() || req.removed == 0 {
        return resync();
    }
    let bytes: usize = req.lines.iter().map(|l| l.len() + 1).sum();
    if bytes > MAX_DOC_BYTES {
        drop_session(&req.doc);
        return SyncAns::TooLarge { too_large: true };
    }
    let mode = mode_of(&req.mode, &req.lang);
    let doc = session(&req.doc, &mode);
    let mut d = doc.lock().unwrap_or_else(|e| e.into_inner());

    let (from, removed) = if req.full || d.mode != mode {
        *d = Doc::new(mode);
        (0, 1)
    } else {
        (req.from, req.removed)
    };
    if !d.synced && !req.full {
        drop(d);
        drop_session(&req.doc);
        return resync();
    }
    if from + removed > d.lines.len() {
        drop(d);
        drop_session(&req.doc);
        return resync();
    }
    let (n, len) = (req.n, req.len);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| d.splice(from, removed, req.lines)));
    let Ok((from, lines)) = result else {
        drop(d);
        drop_session(&req.doc);
        return resync();
    };
    d.synced = true;
    if d.lines.len() != n || d.utf16 != len {
        drop(d);
        drop_session(&req.doc);
        return resync();
    }
    let total: usize = d.lines.iter().map(|l| l.len() + 1).sum();
    if total > MAX_DOC_BYTES {
        drop(d);
        drop_session(&req.doc);
        return SyncAns::TooLarge { too_large: true };
    }
    SyncAns::Patch { ok: true, from, lines }
}

#[derive(Deserialize)]
pub struct BlockReq {
    /// "md" or "code"
    pub mode: String,
    #[serde(default)]
    pub lang: Option<String>,
    pub text: String,
}

#[derive(Serialize)]
pub struct BlockAns {
    /// false when the language has no colouring (the page keeps the plain text)
    pub ok: bool,
    /// one html string per line
    pub lines: Vec<String>,
}

/// Stateless colouring of whole texts: preview code blocks and the Compare original.
pub fn blocks(items: Vec<BlockReq>) -> Vec<BlockAns> {
    let mut budget = MAX_DOC_BYTES;
    items
        .into_iter()
        .map(|it| {
            let mode = mode_of(&it.mode, &it.lang);
            if let Mode::Code(None) = mode {
                return BlockAns { ok: false, lines: Vec::new() };
            }
            if it.text.len() > budget {
                return BlockAns { ok: false, lines: Vec::new() };
            }
            budget -= it.text.len();
            let lines: Vec<String> = it.text.split('\n').map(str::to_owned).collect();
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut d = Doc::new(mode);
                let k = lines.len();
                d.splice(0, 1, lines);
                debug_assert_eq!(d.html.len(), k);
                d.html
            }));
            match r {
                Ok(html) => BlockAns { ok: true, lines: html },
                Err(_) => BlockAns { ok: false, lines: Vec::new() },
            }
        })
        .collect()
}

/* ===================================================================================================
   Tests
=================================================================================================== */
#[cfg(test)]
mod tests {
    use super::*;

    fn full(mode: Mode, text: &str) -> Vec<String> {
        let mut d = Doc::new(mode);
        let lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
        d.splice(0, 1, lines);
        d.html
    }

    /// tiny deterministic generator, no extra crate
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n.max(1) as u64) as usize
        }
    }

    const RUST_SAMPLE: &str = "// header\nfn main() {\n    /* block\n       comment */\n    let s = \"a\\nb\"; // tail\n    let n = 42u32 + 1;\n    println!(\"{}\", s);\n}\n\nstruct P<'a> { x: &'a str }\n";
    const MD_SAMPLE: &str = "# Title\n\nSome **bold** and `code` and [a](b) text.\n\n> quote *em*\n\n- [x] item\n1. num\n\n```rust\nfn x() { /* c\nstill */ }\n```\n\n| a | b |\n|---|---|\n\n~~~js\nconst a = 1;\n~~~\n\n---\nend\n";

    fn edit(rng: &mut Rng, text: &str) -> (usize, usize, Vec<String>, String) {
        // choose a random character range, replace with random snippet, return (from, removed, new_lines, new_text)
        let chars: Vec<char> = text.chars().collect();
        let a = rng.below(chars.len() + 1);
        let b = (a + rng.below(12)).min(chars.len());
        let snippets = ["", "x", "\n", "/*", "*/", "```", "\"", "{", "}", "~~~js\n", "# ", "**", "`", "é", "😀", "\n\n", "// c\n", "```\n"];
        let ins = snippets[rng.below(snippets.len())];
        let mut nt: String = chars[..a].iter().collect();
        nt.push_str(ins);
        nt.extend(chars[b..].iter());
        // line-level delta exactly like the page computes it
        let old_lines: Vec<&str> = text.split('\n').collect();
        let new_lines: Vec<&str> = nt.split('\n').collect();
        let mut p = 0;
        while p < old_lines.len() && p < new_lines.len() && old_lines[p] == new_lines[p] {
            p += 1;
        }
        if p == old_lines.len() && p == new_lines.len() {
            return (0, 1, vec![new_lines[0].to_owned()], nt.clone()); // nothing changed: harmless re-send of line 0
        }
        let p = p.min(old_lines.len() - 1).min(new_lines.len() - 1);
        let mut s = 0;
        while s < old_lines.len() - p - 1 && s < new_lines.len() - p - 1 && old_lines[old_lines.len() - 1 - s] == new_lines[new_lines.len() - 1 - s] {
            s += 1;
        }
        let removed = old_lines.len() - p - s;
        let nl: Vec<String> = new_lines[p..new_lines.len() - s].iter().map(|x| x.to_string()).collect();
        (p, removed, nl, nt)
    }

    fn run_random(mode: Mode, start: &str, seed: u64, rounds: usize) {
        let mut rng = Rng(seed);
        let mut text = start.to_owned();
        let mut doc = Doc::new(mode.clone());
        doc.splice(0, 1, text.split('\n').map(str::to_owned).collect());
        let mut max_patch = 0usize;
        for r in 0..rounds {
            let (from, removed, nl, nt) = edit(&mut rng, &text);
            let (_, patch) = doc.splice(from, removed, nl);
            max_patch = max_patch.max(patch.len());
            text = nt;
            let want = full(mode.clone(), &text);
            assert_eq!(doc.lines.join("\n"), text, "text drifted at round {r}");
            assert_eq!(doc.html, want, "incremental != full at round {r}; text:\n{text}");
            assert_eq!(doc.utf16, text.encode_utf16().count(), "utf16 length at round {r}");
        }
    }

    #[test]
    fn incremental_equals_full_rust() {
        for seed in 1..=6 {
            run_random(Mode::Code(resolve_lang("rust")), RUST_SAMPLE, seed * 7919, 250);
        }
    }

    #[test]
    fn incremental_equals_full_markdown() {
        for seed in 1..=6 {
            run_random(Mode::Md, MD_SAMPLE, seed * 104729, 250);
        }
    }

    #[test]
    fn incremental_equals_full_other_languages() {
        run_random(Mode::Code(resolve_lang("json")), "{\n  \"a\": [1, 2, {\"b\": null}],\n  \"c\": \"x\"\n}\n", 11, 150);
        run_random(Mode::Code(resolve_lang("markup")), "<div class=\"a\">\n  <!-- c\n  d -->\n  <p>x</p>\n</div>\n", 12, 150);
        run_random(Mode::Code(resolve_lang("bash")), "#!/bin/sh\nx=\"$(ls)\"\nif [ -f a ]; then\n  echo \"$x\"\nfi\n", 13, 150);
    }

    #[test]
    fn editing_a_plain_line_touches_only_that_line() {
        let mut d = Doc::new(Mode::Code(resolve_lang("rust")));
        let text: String = (0..500).map(|i| format!("let a{i} = {i};")).collect::<Vec<_>>().join("\n");
        d.splice(0, 1, text.split('\n').map(str::to_owned).collect());
        let (from, patch) = d.splice(250, 1, vec!["let zz = 5;".to_owned()]);
        assert_eq!((from, patch.len()), (250, 1), "only the edited line should be re-coloured");
    }

    #[test]
    fn opening_a_block_comment_recolors_until_it_closes() {
        let mut d = Doc::new(Mode::Code(resolve_lang("rust")));
        let text = "let a = 1;\nlet b = 2;\n/* x */\nlet c = 3;\nlet d = 4;";
        d.splice(0, 1, text.split('\n').map(str::to_owned).collect());
        // turn line 1 into an unterminated comment start: lines after it change colour until the existing `*/`
        let (from, patch) = d.splice(1, 1, vec!["/* open".to_owned()]);
        assert_eq!(from, 1);
        assert!(patch.len() >= 2, "following lines must be re-coloured");
        assert!(patch[1].contains("token comment"), "{:?}", patch);
    }

    #[test]
    fn rust_tokens_get_the_known_classes() {
        let h = full(Mode::Code(resolve_lang("rust")), "fn main() { let s = \"a\"; // c\n}");
        let j = h.join("\n");
        assert!(j.contains("class=\"token keyword\" style=\"color:var(--t-kw,#8250df)\">fn</span>"), "{j}");
        assert!(j.contains("token string"), "{j}");
        assert!(j.contains("token comment"), "{j}");
        assert!(j.contains("token function"), "{j}");
    }

    #[test]
    fn text_is_never_altered_and_is_escaped() {
        for (lang, text) in [("rust", "let x = a < b && c > d; // <b>&amp;</b>"), ("markup", "<a href=\"x\">&amp; <b>t</b></a>"), ("json", "{\"k\": \"<v>\"}")] {
            let h = full(Mode::Code(resolve_lang(lang)), text).join("\n");
            // escaped text never contains a raw '<', so every '<' starts one of OUR tags
            let mut stripped = String::new();
            let mut in_tag = false;
            for c in h.chars() {
                match (in_tag, c) {
                    (false, '<') => in_tag = true,
                    (true, '>') => in_tag = false,
                    (false, c) => stripped.push(c),
                    _ => {}
                }
            }
            let back = stripped.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
            assert_eq!(back, text, "{lang}: text changed: {h}");
            assert!(!h.contains("<b>") && !h.contains("<v>"), "{lang}: unescaped html in {h}");
        }
    }

    #[test]
    fn markdown_matches_the_old_javascript_output() {
        let h = full(Mode::Md, MD_SAMPLE);
        assert_eq!(h[0], "<span class=\"md-h\"># Title</span>");
        assert_eq!(h[2], "Some <span class=\"md-bold\">**bold**</span> and <span class=\"md-code\">`code`</span> and <span class=\"md-link\">[a](b)</span> text.");
        assert_eq!(h[4], "<span class=\"md-quote\">&gt; </span>quote <span class=\"md-em\">*em*</span>");
        assert_eq!(h[6], "<span class=\"md-list\">- [x] </span>item");
        assert_eq!(h[9], "<span class=\"md-fence\">```<span class=\"md-lang\">rust</span></span>");
        assert!(h[10].contains("token keyword"));
        assert_eq!(h[12], "<span class=\"md-fence\">```</span>");
        assert_eq!(h[14], "<span class=\"md-table\">|</span> a <span class=\"md-table\">|</span> b <span class=\"md-table\">|</span>");
        assert_eq!(h[21], "<span class=\"md-hr\">---</span>");
        assert_eq!(h[22], "end");
    }

    #[test]
    fn unclosed_fence_runs_to_the_end_and_unknown_language_stays_plain() {
        let h = full(Mode::Md, "```zzz-nope\nfn x() {}\n# not a heading");
        assert_eq!(h[1], "fn x() {}");
        assert_eq!(h[2], "# not a heading");
        let h = full(Mode::Md, "```rust\nfn x() {}\n# still code");
        assert!(h[1].contains("token keyword"));
        assert!(!h[2].contains("md-h"));
    }

    #[test]
    fn language_names_from_the_page_resolve() {
        for n in [
            "python", "c", "go", "jsx", "tsx", "kotlin", "swift", "rust", "java", "dart", "javascript", "typescript", "json", "yaml", "toml", "bash", "sql", "css", "markup", "diff",
            "py", "pyw", "h", "kt", "kts", "rs", "js", "mjs", "cjs", "ts", "mts", "cts", "jsonc", "yml", "sh", "zsh", "html", "htm", "xhtml", "xml", "svg", "patch", "golang", "psql", "mysql", "markdown",
        ] {
            assert!(resolve_lang(n).is_some(), "{n} does not resolve");
        }
        for n in ["", "text", "plain", "zzz-nope"] {
            assert!(resolve_lang(n).is_none(), "{n} should not resolve");
        }
    }

    #[test]
    fn sync_protocol_full_delta_and_resync() {
        let id = "t-sync".to_string();
        let mk = |from, removed, lines: Vec<&str>, n, len, full| SyncReq { doc: id.clone(), mode: "code".into(), lang: Some("rust".into()), from, removed, lines: lines.into_iter().map(String::from).collect(), n, len, full };
        // delta before any full text: asks for resync
        assert!(matches!(sync(mk(0, 1, vec!["x"], 1, 1, false)), SyncAns::Resync { .. }));
        // full text "let a = 1;\nlet b;" = 10 + 1 + 6 = 17 chars, 2 lines
        assert!(matches!(sync(mk(0, 1, vec!["let a = 1;", "let b;"], 2, 17, true)), SyncAns::Patch { .. }));
        // edit line 1
        match sync(mk(1, 1, vec!["let bb;"], 2, 18, false)) {
            SyncAns::Patch { from, lines, .. } => assert_eq!((from, lines.len()), (1, 1)),
            _ => panic!("expected a patch"),
        }
        // wrong checksum: resync and the session is gone
        assert!(matches!(sync(mk(1, 1, vec!["let c;"], 2, 999, false)), SyncAns::Resync { .. }));
        assert!(matches!(sync(mk(1, 1, vec!["let c;"], 2, 17, false)), SyncAns::Resync { .. }));
        close(&id);
    }

    #[test]
    fn blocks_batch_colours_and_reports_unknown() {
        let r = blocks(vec![
            BlockReq { mode: "code".into(), lang: Some("rs".into()), text: "fn a() {}\nlet x = 1;".into()},
            BlockReq { mode: "code".into(), lang: Some("nope-lang".into()), text: "x".into()},
            BlockReq { mode: "md".into(), lang: None, text: "# h\ntext".into()},
        ]);
        assert!(r[0].ok && r[0].lines.len() == 2);
        assert!(!r[1].ok);
        assert!(r[2].ok && r[2].lines[0].contains("md-h"));
    }

    #[test]
    fn every_session_is_capped() {
        for i in 0..20 {
            let id = format!("cap-{i}");
            sync(SyncReq { doc: id, mode: "md".into(), lang: None, from: 0, removed: 1, lines: vec!["a".into()], n: 1, len: 1, full: true });
        }
        let s = sessions().lock().unwrap();
        assert!(s.map.len() <= MAX_SESSIONS + 1);
    }

    #[test]
    fn log_files_and_log_fences_use_tailspin() {
        assert_eq!(resolve_lang("log").as_deref(), Some("log"));
        let line = "2026-10-19 02:09:50 ERROR GET /x 200 \"quoted\" true 12ms <b>&amp;";
        let h = full(Mode::Code(resolve_lang("log")), line).join("\n");
        assert!(h.contains("style="), "tailspin colours expected: {h}");
        assert!(!h.contains("class=\"token"), "{h}");
        assert!(!h.contains("<b>"), "unescaped html: {h}");
        // same through a Markdown fence, and the text is never altered
        let md = full(Mode::Md, &format!("```log\n{line}\n```"));
        assert!(md[1].contains("style="), "{:?}", md);
        let strip = |s: &str| {
            let (mut o, mut tag) = (String::new(), false);
            for c in s.chars() {
                match (tag, c) { (false, '<') => tag = true, (true, '>') => tag = false, (false, c) => o.push(c), _ => {} }
            }
            o.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&#x27;", "'").replace("&amp;", "&")
        };
        assert_eq!(strip(&h), line);
        assert_eq!(strip(&md[1]), line);
        println!("LOG HTML: {h}");
    }

    #[test]
    fn log_mode_is_incremental_too() {
        run_random(Mode::Code(resolve_lang("log")), "2026-10-19 02:09:50 INFO start\n2026-10-19 02:09:51 WARN slow 12ms\nERROR boom {\"a\": 1}\n", 21, 120);
    }

    #[test]
    fn convert_as_table_colours_toml_and_xml_like_bash() {
        let text = "name = \"x\"\nif [ -f a ]; then echo \"$HOME\"; fi\n";
        let item = |lang: &str| BlockReq { mode: "code".into(), lang: Some(lang.into()), text: text.into() };
        let r = blocks(vec![item("toml"), item("xml"), item("bash"), item("json")]);
        assert_eq!(r[0].lines, r[2].lines, "toml must be coloured exactly like bash");
        assert_eq!(r[1].lines, r[2].lines, "xml too");
        assert_ne!(r[3].lines, r[2].lines, "json is not converted");
        // and as fence tags in Markdown
        let md = |tag: &str| BlockReq { mode: "md".into(), lang: None, text: format!("```{tag}\n{text}```") };
        let m = blocks(vec![md("toml"), md("bash")]);
        assert_eq!(m[0].lines[1..3], m[1].lines[1..3]);
    }
}