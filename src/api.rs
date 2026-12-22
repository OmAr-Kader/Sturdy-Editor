use crate::paths::{self, file_name, has_allowed_ext, in_root, rel};
use crate::resolve::{self, lf, MAX_FILE};
use crate::{docsession, AppState};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use pulldown_cmark::{html, CodeBlockKind, CowStr, Event, Options, Parser, Tag, TagEnd};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

pub type St = State<Arc<AppState>>;
const MAX_BODY: usize = 20 * 1024 * 1024;
const FILENAME_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'%')
    .add(b'/')
    .add(b'\\')
    .add(b'?')
    .add(b'#')
    .add(b'&')
    .add(b'+')
    .add(b';');

pub(crate) fn mtime_tag(meta: &std::fs::Metadata) -> String {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| format!("{}.{:09}", d.as_secs(), d.subsec_nanos()))
        .unwrap_or_default()
}

/// Longest line in bytes (newline-delimited). Used to switch off wrapping and language parsing for
/// minified/single-line files before they are loaded into CodeMirror.
pub(crate) fn max_line_len(bytes: &[u8]) -> usize {
    bytes.split(|b| *b == b'\n').map(|line| line.len()).max().unwrap_or(0)
}

/// `Some(reason)` when these bytes are not text the editor may write back: UTF-16 (a BOM), a NUL
/// byte, or malformed UTF-8. Saving re-checks the file on disk with the same test.
pub(crate) fn text_problem(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Some("This file is UTF-16; it opens read-only");
    }
    if bytes.contains(&0) {
        return Some("This file contains a NUL byte; it looks binary and opens read-only");
    }
    if std::str::from_utf8(bytes).is_err() {
        return Some("This file is not valid UTF-8; it opens read-only");
    }
    None
}

/// Previous contents of overwritten files: `~/.sturdy-editor-backups/<name>-<hash8>-<millis>.bak`, newest ~50.
fn backups_dir() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-backups")
}

fn write_backup(abs: &std::path::Path, bytes: &[u8]) {
    let dir = backups_dir();
    let _ = std::fs::create_dir_all(&dir);
    let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tag = fnv1a_hex(&abs.to_string_lossy());
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{name}-{}-{millis}.bak", &tag[..8]));
    if std::fs::write(&path, bytes).is_err() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(&dir) else { return };
    let mut older: Vec<(std::time::SystemTime, PathBuf)> = rd
        .filter_map(|e| {
            let e = e.ok()?;
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("bak") {
                return None;
            }
            Some((e.metadata().ok()?.modified().ok()?, p))
        })
        .collect();
    if older.len() <= 50 {
        return;
    }
    older.sort_by_key(|(t, _)| *t);
    for (_, p) in older.iter().take(older.len() - 50) {
        let _ = std::fs::remove_file(p);
    }
}

/* ---------- errors & responses ---------- */
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    message: String,
    extra: Map<String, Value>,
}

impl ApiError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status: StatusCode::from_u16(status).unwrap(), message: message.into(), extra: Map::new() }
    }
}

fn no_store(mut r: Response) -> Response {
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    r
}

pub fn json_response(status: StatusCode, v: Value) -> Response {
    no_store((status, [(header::CONTENT_TYPE, "application/json; charset=utf-8")], v.to_string()).into_response())
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut body = Map::new();
        body.insert("error".into(), Value::String(self.message));
        body.extend(self.extra);
        json_response(self.status, Value::Object(body))
    }
}

type Res = Result<Response, ApiError>;
fn ok(v: Value) -> Res {
    Ok(json_response(StatusCode::OK, v))
}

fn io_err(e: std::io::Error) -> ApiError {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        return ApiError::new(
            403,
            "The operating system blocked access. On macOS: System Settings > Privacy & Security > Files and Folders (or Full Disk Access), then allow Sturdy Editor",
        );
    }
    let status = if e.kind() == std::io::ErrorKind::NotFound { 404 } else { 500 };
    ApiError::new(status, e.to_string())
}

async fn body<T: DeserializeOwned>(req: Request) -> Result<T, ApiError> {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_BODY)
        .await
        .map_err(|_| ApiError::new(413, "File too large"))?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return serde_json::from_slice(b"{}").map_err(|_| ApiError::new(400, "Invalid JSON"));
    }
    serde_json::from_slice(&bytes).map_err(|_| ApiError::new(400, "Invalid JSON"))
}

/* ---------- request guard (blocks other pages / forged origins) ---------- */
/// The only Host the app's page ever uses (`mdeditor://app/`). Sturdy Editor.app sets it on every
/// request it hands to the helper; there is no network listener any more.
pub const HOST: &str = "app";

fn host_of(h: &HeaderMap) -> &str {
    h.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("")
}

pub fn host_ok(h: &HeaderMap) -> bool {
    host_of(h) == HOST
}

pub fn guard(method: &Method, h: &HeaderMap) -> Result<(), ApiError> {
    if !host_ok(h) {
        return Err(ApiError::new(403, "Bad host"));
    }
    if let Some(origin) = h.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        // mdeditor://app (the app's custom scheme)
        let o = origin.split_once("://").map_or(origin, |(_, rest)| rest);
        if o != HOST {
            return Err(ApiError::new(403, "Bad origin"));
        }
    }
    if method == Method::POST {
        if h.get("x-md-editor").and_then(|v| v.to_str().ok()) != Some("1") {
            return Err(ApiError::new(403, "Missing header"));
        }
        let ct = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
        if !ct.starts_with("application/json") {
            return Err(ApiError::new(415, "JSON only"));
        }
    }
    Ok(())
}

/// HTML forms cannot send the API's custom header. Export is read-only, so it uses the same Host /
/// Origin checks and additionally honours Fetch Metadata when the browser provides it.
fn guard_form(h: &HeaderMap) -> Result<(), ApiError> {
    if !host_ok(h) {
        return Err(ApiError::new(403, "Bad host"));
    }
    if let Some(origin) = h.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let o = origin.split_once("://").map_or(origin, |(_, rest)| rest);
        if o != HOST {
            return Err(ApiError::new(403, "Bad origin"));
        }
    }
    if let Some(site) = h.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if !matches!(site, "same-origin" | "same-site" | "none") {
            return Err(ApiError::new(403, "Bad origin"));
        }
    }
    Ok(())
}

pub async fn guard_mw(req: Request, next: Next) -> Response {
    let is_export_form = req.method() == Method::POST
        && req.uri().path() == "/api/export"
        && req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|ct| ct.to_ascii_lowercase().starts_with("application/x-www-form-urlencoded"))
            .unwrap_or(false);
    let checked = if is_export_form { guard_form(req.headers()) } else { guard(req.method(), req.headers()) };
    match checked {
        Ok(()) => next.run(req).await,
        Err(e) => e.into_response(),
    }
}

/* ---------- remembered permissions for files outside the root ---------- */
fn allowed_file() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-allowed.json")
}

/// Files the user allowed in an earlier session (external drives etc.).
pub fn load_allowed() -> std::collections::HashSet<PathBuf> {
    std::fs::read_to_string(allowed_file())
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<String>>(&t).ok())
        .map(|v| v.into_iter().map(PathBuf::from).collect())
        .unwrap_or_default()
}

/// Allow one file or project folder outside the root, and remember it across restarts.
fn approve(st: &AppState, abs: PathBuf) {
    let mut ap = st.approved.lock().unwrap();
    if ap.insert(abs) {
        let list: Vec<String> = ap.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        let _ = write_atomic(&allowed_file(), serde_json::to_string(&list).unwrap_or_default().as_bytes());
    }
}

fn save_approved(st: &AppState) {
    let ap = st.approved.lock().unwrap();
    let list: Vec<String> = ap.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    let _ = write_atomic(&allowed_file(), serde_json::to_string(&list).unwrap_or_default().as_bytes());
}

fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

/* ---------- path policy ---------- */
/// True when `abs` is `root` itself or lies inside it.
fn within(root: &std::path::Path, abs: &std::path::Path) -> bool {
    abs == root || in_root(root, abs)
}

/// An approved path may be a single file or a project folder (then everything under it is allowed).
fn approved_path(st: &AppState, abs: &std::path::Path) -> bool {
    let ap = st.approved.lock().unwrap();
    ap.iter().any(|a| abs == a || (abs.starts_with(a) && a.is_dir()))
}

/// Resolve a client path and enforce the folder policy, without requiring a supported extension
/// (used by project tree operations that also touch folders).
fn to_abs_any(st: &AppState, p: Option<String>) -> Result<PathBuf, ApiError> {
    let p = p.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    let in_extra = st.extra_roots.iter().any(|r| within(r, &abs));
    if !within(&st.root, &abs) && !in_extra && !approved_path(st, &abs) {
        let mut e = ApiError::new(
            403,
            format!("That file is outside {} and has not been allowed yet", st.root.display()),
        );
        e.extra.insert("outside".into(), Value::Bool(true));
        return Err(e);
    }
    Ok(abs)
}

fn to_abs(st: &AppState, p: Option<String>) -> Result<PathBuf, ApiError> {
    let abs = to_abs_any(st, p)?;
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    Ok(abs)
}

/* ---------- handlers ---------- */
/// Handshake: the app checks that the helper speaks the same API version. Reveals nothing but
/// the app name and version.
pub const API_VERSION: u32 = 5;

pub async fn hello(headers: HeaderMap) -> Res {
    if !host_ok(&headers) {
        return Err(ApiError::new(403, "Bad host"));
    }
    ok(json!({ "app": "sturdy-editor", "api": API_VERSION }))
}

pub async fn ping(State(st): St) -> Res {
    ok(json!({ "ok": true, "root": st.root.to_string_lossy() }))
}

#[derive(Deserialize)]
struct StatsReq {
    text: String,
}

#[derive(Deserialize, Default)]
struct RenderReq {
    text: Option<String>,
    client: Option<String>,
    seq: Option<u64>,
}

/// 64-bit FNV-1a, hex. The preview compares these hashes to replace only the blocks that changed.
pub(crate) fn fnv1a_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// The label the preview's code header shows, matching the old JavaScript ALIASES/LABELS tables.
fn display_lang(raw: &str) -> String {
    let t = raw.trim().to_ascii_lowercase();
    let name = match t.as_str() {
        "rs" => "rust",
        "py" | "pyw" => "python",
        "golang" => "go",
        "kt" | "kts" => "kotlin",
        "sh" | "shell" | "zsh" | "console" => "bash",
        "js" | "mjs" | "cjs" => "javascript",
        "ts" => "typescript",
        "yml" => "yaml",
        "psql" | "pgsql" | "plpgsql" | "mysql" | "sqlite" | "tsql" => "sql",
        "html" | "xml" | "svg" => "markup",
        "patch" => "diff",
        other => other,
    };
    match name {
        "markup" => "html".to_string(),
        "" | "plain" => "text".to_string(),
        other => other.to_string(),
    }
}

/// A fenced/indented code block in the exact `.codeblock` / `.codehead` markup the stylesheet and
/// the copy button expect. The text is coloured by highlight.rs; unknown languages stay plain.
fn code_block_html(kind: &CodeBlockKind<'_>, text: &str) -> String {
    let raw = match kind {
        CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_string(),
        CodeBlockKind::Indented => String::new(),
    };
    let source = text.strip_suffix('\n').unwrap_or(text);
    let label = display_lang(&raw);
    let colored = !raw.is_empty() && crate::highlight::resolve_lang(&raw).is_some();
    let data_lang = if colored { label.as_str() } else { "text" };

    let mut body = String::new();
    if colored {
        let mut answers = crate::highlight::blocks(vec![crate::highlight::BlockReq {
            mode: "code".into(),
            lang: Some(raw.clone()),
            text: source.to_string(),
        }]);
        if answers.first().map(|a| a.ok).unwrap_or(false) {
            body = answers.remove(0).lines.join("\n");
        } else {
            crate::highlight::esc(source, &mut body);
        }
    } else {
        crate::highlight::esc(source, &mut body);
    }

    let mut out = String::with_capacity(body.len() + 220);
    out.push_str("<div class=\"codeblock\" data-lang=\"");
    out.push_str(&html_escape(data_lang));
    out.push_str("\"><div class=\"codehead\"><span class=\"lang\"><span class=\"dot\"></span>");
    out.push_str(&html_escape(&label));
    out.push_str("</span><button type=\"button\" class=\"copy\" aria-label=\"Copy code\">Copy</button></div>");
    out.push_str("<pre");
    if colored {
        out.push_str(" class=\"language-");
        out.push_str(&html_escape(data_lang));
        out.push('"');
    }
    out.push_str("><code");
    if colored {
        out.push_str(" class=\"language-");
        out.push_str(&html_escape(data_lang));
        out.push('"');
    }
    out.push('>');
    out.push_str(&body);
    out.push_str("</code></pre></div>");
    out
}

fn markdown_options() -> Options {
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_FOOTNOTES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options
}

/// Heading anchor slug, matching the preview's old JavaScript slugger:
/// trim, lowercase, drop everything except letters/numbers/whitespace/hyphens, then collapse
/// whitespace runs into single hyphens. Kept in Rust so anchor lookups never scan the DOM.
fn heading_slug(text: &str) -> String {
    let lower = text.trim().to_lowercase();
    let mut out = String::new();
    let mut pending_space = false;
    for ch in lower.chars() {
        if ch.is_alphanumeric() || ch == '-' {
            if pending_space && !out.is_empty() {
                out.push('-');
            }
            pending_space = false;
            out.push(ch);
        } else if ch.is_whitespace() {
            pending_space = true;
        }
    }
    out
}

/// Adds the computed `id` to every heading in a block's event stream. pulldown-cmark emits the
/// heading start before its text, so headings are buffered until their matching end event.
fn add_heading_ids(events: Vec<Event<'_>>) -> Vec<Event<'_>> {
    let mut out = Vec::with_capacity(events.len());
    let mut i = 0;
    while i < events.len() {
        if let Event::Start(Tag::Heading { level, id, classes, attrs }) = &events[i] {
            let level = *level;
            let existing_id = id.clone();
            let classes = classes.clone();
            let attrs = attrs.clone();
            let mut text = String::new();
            let mut j = i + 1;
            while j < events.len() {
                match &events[j] {
                    Event::End(TagEnd::Heading(_)) => break,
                    Event::Text(t) | Event::Code(t) => text.push_str(t),
                    Event::SoftBreak | Event::HardBreak => text.push(' '),
                    _ => {}
                }
                j += 1;
            }
            let id = existing_id.or_else(|| Some(CowStr::from(heading_slug(&text))));
            out.push(Event::Start(Tag::Heading { level, id, classes, attrs }));
            if j < events.len() {
                out.extend(events[i + 1..=j].iter().cloned());
                i = j + 1;
            } else {
                out.extend(events[i + 1..].iter().cloned());
                i = events.len();
            }
        } else {
            out.push(events[i].clone());
            i += 1;
        }
    }
    out
}

fn flush_block<'a>(cur: &mut Vec<Event<'a>>, out: &mut Vec<(String, String)>) {
    if cur.is_empty() {
        return;
    }
    let rendered = if let Some(Event::Start(Tag::CodeBlock(kind))) = cur.first() {
        let text: String = cur
            .iter()
            .filter_map(|e| match e {
                Event::Text(t) => Some(t.as_ref()),
                _ => None,
            })
            .collect();
        code_block_html(kind, &text)
    } else {
        let mut s = String::new();
        let events = add_heading_ids(cur.drain(..).collect());
        html::push_html(&mut s, events.into_iter());
        s
    };
    cur.clear();
    if rendered.is_empty() {
        return;
    }
    let h = fnv1a_hex(&rendered);
    out.push((h, rendered));
}

/// Splits the document into top-level blocks (paragraph, heading, list, code block, ...) and renders
/// each one separately. Stable hashes let the page replace only the blocks that changed.
fn render_blocks(text: &str) -> Vec<(String, String)> {
    let parser = Parser::new_ext(text, markdown_options()).filter(|event| {
        !matches!(event, pulldown_cmark::Event::Html(_) | pulldown_cmark::Event::InlineHtml(_))
    });

    let mut out: Vec<(String, String)> = Vec::new();
    let mut cur: Vec<Event<'_>> = Vec::new();
    let mut depth = 0usize;
    for event in parser {
        match &event {
            Event::Start(_) => {
                if depth == 0 && !cur.is_empty() {
                    flush_block(&mut cur, &mut out);
                }
                depth += 1;
                cur.push(event);
            }
            Event::End(_) => {
                cur.push(event);
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    flush_block(&mut cur, &mut out);
                }
            }
            Event::Rule if depth == 0 => {
                if !cur.is_empty() {
                    flush_block(&mut cur, &mut out);
                }
                cur.push(event);
                flush_block(&mut cur, &mut out);
            }
            _ => cur.push(event),
        }
    }
    flush_block(&mut cur, &mut out);
    out
}

/// Counts exactly like the JavaScript status line did, but without allocating line/word arrays in
/// the web-content process. `chars` is UTF-16 code units because that is what `String.length` reports.
fn text_stats(text: &str) -> (usize, usize, usize) {
    let words = text.split_whitespace().count();
    let chars = text.encode_utf16().count();
    let lines = if text.is_empty() { 0 } else { text.as_bytes().iter().filter(|b| **b == b'\n').count() + 1 };
    (words, chars, lines)
}

pub async fn stats(req: Request) -> Res {
    let StatsReq { text } = body(req).await?;
    let (words, chars, lines) = tokio::task::spawn_blocking(move || text_stats(&text))
        .await
        .map_err(|_| ApiError::new(500, "Stats failed"))?;
    ok(json!({ "words": words, "chars": chars, "lines": lines }))
}

/// Markdown rendering lives in Rust so Preview has no multi-megabyte JavaScript parser dependency.
/// Raw HTML is disabled; this makes the returned fragment safe to insert directly in the app page.
/// Each answer carries per-block hashes so the page can patch only what changed. A stale `seq` for
/// the same `client` (a tab) is skipped, so an older render can never overwrite a newer one.
pub async fn render_markdown(State(st): St, req: Request) -> Res {
    let RenderReq { text, client, seq } = body(req).await?;
    if let (Some(seq), Some(client)) = (seq, client.filter(|c| !c.is_empty())) {
        let mut seqs = st.render_seq.lock().unwrap();
        if seqs.len() >= 64 && !seqs.contains_key(&client) {
            seqs.clear();   // bounded memory: a page that keeps creating ids cannot grow this forever
        }
        let last = seqs.get(&client).copied().unwrap_or(0);
        if seq <= last {
            return ok(json!({ "stale": true }));
        }
        seqs.insert(client, seq);
    }
    let text = text.unwrap_or_default();
    let blocks = tokio::task::spawn_blocking(move || render_blocks(&text))
        .await
        .map_err(|_| ApiError::new(500, "Preview rendering failed"))?;
    let html: String = blocks.iter().map(|(_, block)| block.as_str()).collect();
    let blocks: Vec<Value> = blocks
        .into_iter()
        .map(|(h, html)| json!({ "h": h, "html": html }))
        .collect();
    ok(json!({ "html": html, "blocks": blocks }))
}

#[derive(Deserialize, Default)]
struct ResolveReq {
    name: Option<String>,
    content: Option<String>,
    /// exact location reported by the browser's drop event (Safari), if any
    path: Option<String>,
}

pub async fn resolve_file(State(st): St, req: Request) -> Res {
    let ResolveReq { name, content, path } = body(req).await?;
    let name = name.unwrap_or_default();
    let base = name.rsplit(['/', '\\']).next().unwrap_or("").to_string();
    if base.is_empty() || !has_allowed_ext(std::path::Path::new(&base)) {
        return Err(ApiError::new(400, "Unsupported file name"));
    }
    let want = lf(&content.unwrap_or_default());
    let t0 = Instant::now();
    // Exact path from the drop: accepted anywhere (e.g. an external drive) but only when the file
    // on disk has exactly the content that was dropped, so it is the file the user dragged.
    if let Some(hint) = path.filter(|p| !p.trim().is_empty() && !p.contains('\0')) {
        let abs = paths::resolve(&st.root, &hint);
        if has_allowed_ext(&abs) {
            let (ok, tag) = match tokio::fs::metadata(&abs).await {
                Ok(m) if m.is_file() && m.len() <= resolve::MAX_FILE => {
                    let tag = mtime_tag(&m);
                    let ok = tokio::fs::read(&abs)
                        .await
                        .map(|b| lf(&String::from_utf8_lossy(&b)) == want)
                        .unwrap_or(false);
                    (ok, tag)
                }
                _ => (false, String::new()),
            };
            if ok {
                approve(&st, abs.clone());
                return ok_json_resolved(&st, rel(&st.root, &abs), tag, t0);
            }
        }
        // an exact path was given and it did not match: never search by name instead
        return ok(json!({ "identical": [], "sameName": [], "root": st.root.to_string_lossy(), "ms": 0 }));
    }
    let mut spot = resolve::spotlight(&st.root, &base, true).await;
    spot.extend(resolve::spotlight(std::path::Path::new("/Volumes"), &base, false).await);
    let root = st.root.clone();
    let m = tokio::task::spawn_blocking(move || resolve::find(&root, &base, &want, spot))
        .await
        .map_err(|e| ApiError::new(500, e.to_string()))?;
    // identical copies outside the root (external drives) become editable
    for r in &m.identical {
        let abs = paths::resolve(&st.root, r);
        if !in_root(&st.root, &abs) {
            approve(&st, abs);
        }
    }
    ok(json!({
        "identical": m.identical, "sameName": m.same_name,
        "root": st.root.to_string_lossy(), "ms": t0.elapsed().as_millis() as u64,
    }))
}

fn ok_json_resolved(st: &AppState, r: String, mtime: String, t0: Instant) -> Res {
    ok(json!({
        "identical": [r], "sameName": [], "mtime": mtime,
        "root": st.root.to_string_lossy(), "ms": t0.elapsed().as_millis() as u64,
    }))
}

/// The OS file dialogs belong to Sturdy Editor.app (an XPC service cannot show windows). The app shows
/// the panel and then calls this route with the chosen path and its private `X-MD-Native` token,
/// which the web page never sees: the app strips that header from every request the page makes,
/// so the page cannot approve a path without the user choosing it in a real dialog.
fn require_native(st: &AppState, h: &HeaderMap) -> Result<(), ApiError> {
    let given = h.get("x-md-native").and_then(|v| v.to_str().ok()).unwrap_or("");
    if st.native_token.is_empty() || given != st.native_token {
        return Err(ApiError::new(403, "File dialogs are handled by the app"));
    }
    Ok(())
}

#[derive(Deserialize, Default)]
struct ChosenReq {
    chosen: Option<String>,
}

fn chosen_path(chosen: Option<String>) -> Option<PathBuf> {
    chosen.filter(|s| !s.trim().is_empty() && !s.contains('\0')).map(|s| paths::normalize(std::path::Path::new(&s)))
}

pub async fn pick(State(st): St, req: Request) -> Res {
    require_native(&st, req.headers())?;
    let ChosenReq { chosen } = body(req).await?;
    let Some(abs) = chosen_path(chosen) else {
        return ok(json!({ "cancelled": true }));
    };
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    if !tokio::fs::metadata(&abs).await.map(|m| m.is_file()).unwrap_or(false) {
        return Err(ApiError::new(404, "That file does not exist"));
    }
    // chosen by the user in a native dialog: allowed even outside the root
    approve(&st, abs.clone());
    let bytes = tokio::fs::read(&abs).await.map_err(io_err)?;
    ok(json!({ "path": rel(&st.root, &abs), "name": file_name(&abs), "content": String::from_utf8_lossy(&bytes) }))
}

#[derive(Deserialize, Default)]
struct PickSaveReq {
    chosen: Option<String>,
    ext: Option<String>,
}

/// Save panel result: only records the location (nothing is written); the page then calls
/// /api/saveas. `appended` = the name had no supported extension, so one was added and the OS
/// panel has not asked about overwriting that exact name.
pub async fn pick_save(State(st): St, req: Request) -> Res {
    require_native(&st, req.headers())?;
    let PickSaveReq { chosen, ext } = body(req).await?;
    let Some(mut abs) = chosen_path(chosen) else {
        return ok(json!({ "cancelled": true }));
    };
    let mut appended = false;
    if !has_allowed_ext(&abs) {
        let ext = ext.filter(|e| paths::EXTS.contains(&e.as_str())).unwrap_or_else(|| "md".into());
        let mut s = abs.into_os_string();
        s.push(".");
        s.push(ext);
        abs = PathBuf::from(s);
        appended = true;
    }
    if !in_root(&st.root, &abs) && !st.extra_roots.iter().any(|r| in_root(r, &abs)) {
        approve(&st, abs.clone());   // chosen in the native dialog: allowed outside the root
    }
    ok(json!({ "path": rel(&st.root, &abs), "name": file_name(&abs), "appended": appended }))
}

#[derive(Deserialize, Default)]
struct PathReq {
    path: Option<String>,
}

#[derive(Deserialize, Default)]
struct ReadRangeReq {
    path: Option<String>,
    offset: Option<u64>,
    length: Option<usize>,
}

#[derive(Deserialize, Default)]
struct IconReq {
    name: Option<String>,
    dark: Option<bool>,
    dir: Option<bool>,
}

/// One icon lookup, shared by /api/fileicon and /api/fileicons. Pure in-memory lookup (no I/O).
fn icon_for(name: &str, dark: bool, dir: bool) -> (String, String) {
    let trimmed = name.trim();
    let is_dir = dir || trimmed.ends_with('/') || trimmed.ends_with('\\');
    // keep only the last path component, so "dir/Cargo.toml" and "Cargo.toml" give the same icon
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let base = if base.is_empty() { "untitled.md" } else { base };
    let theme = if dark { devicons::Theme::Dark } else { devicons::Theme::Light };
    let icon = if is_dir {
        // devicons treats a trailing slash as a directory (and lets directory icons win over dots)
        devicons::icon_for_file(std::path::Path::new(&format!("{base}/")), &Some(theme))
    } else {
        devicons::icon_for_file(base, &Some(theme))
    };
    (icon.icon.to_string(), icon.color.to_string())
}

/// File-type icon for a tab or project tree: `{ glyph, color }`. `glyph` is a Nerd Font code point
/// (the app bundles "Symbols Nerd Font Mono" to draw it); `color` is `#rrggbb`, picked for a dark
/// or light theme. Pure lookup: it never touches the disk, so the name does not have to exist.
pub async fn file_icon(State(_st): St, req: Request) -> Res {
    let IconReq { name, dark, dir } = body(req).await?;
    let (glyph, color) = icon_for(name.as_deref().unwrap_or(""), dark.unwrap_or(true), dir.unwrap_or(false));
    ok(json!({ "glyph": glyph, "color": color }))
}

#[derive(Deserialize)]
struct IconItem {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    dir: Option<bool>,
}

#[derive(Deserialize)]
struct IconsReq {
    #[serde(default)]
    dark: Option<bool>,
    #[serde(default)]
    items: Vec<IconItem>,
}

/// Batch form of /api/fileicon: one request per directory level instead of one per row.
/// The answer is positional — `icons[i]` belongs to `items[i]` — and always the same length.
pub async fn file_icons(State(_st): St, req: Request) -> Res {
    let IconsReq { dark, items } = body(req).await?;
    if items.len() > 4096 {
        return Err(ApiError::new(413, "Too many icons"));
    }
    let dark = dark.unwrap_or(true);
    let icons: Vec<Value> = items
        .into_iter()
        .map(|it| {
            let (glyph, color) = icon_for(it.name.as_deref().unwrap_or(""), dark, it.dir.unwrap_or(false));
            json!({ "glyph": glyph, "color": color })
        })
        .collect();
    ok(json!({ "icons": icons }))
}

fn last_file() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-last.json")
}

pub fn load_last() -> Option<PathBuf> {
    std::fs::read_to_string(last_file())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("path").and_then(|p| p.as_str()).map(PathBuf::from))
}

/// Called by Sturdy Editor.app with the exact path Finder gave it. The path is stored (and saved to
/// disk) BEFORE this answers, so the launcher can open the browser link right after.
pub async fn open_file(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let p = path.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;

    if meta.is_dir() {
        // A folder is NOT approved here: that still requires the app's private dialog token
        // (/api/project/open). This only tells the app which kind of path it was handed, so the
        // shell never has to stat the filesystem itself.
        return ok(json!({ "ok": true, "kind": "dir", "path": abs.to_string_lossy() }));
    }
    if !meta.is_file() {
        return Err(ApiError::new(400, "That path is not a file"));
    }
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    approve(&st, abs.clone());
    *st.last_open.lock().unwrap() = Some(abs.clone());
    let _ = write_atomic(&last_file(), json!({ "path": abs.to_string_lossy() }).to_string().as_bytes());
    ok(json!({ "ok": true, "kind": "file", "path": abs.to_string_lossy() }))
}

/// The page opened with ?open asks for the file handed over by the launcher. With several tabs
/// the page names its file explicitly (`path`, from `?file=`); it must already have been approved
/// by /api/open, so this cannot read anything /api/open would have refused. Without `path` it
/// falls back to the last file handed over (older launchers).
pub async fn last_open(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = match path.filter(|s| !s.trim().is_empty() && !s.contains('\0')) {
        Some(p) => {
            let abs = paths::resolve(&st.root, &p);
            if !has_allowed_ext(&abs) || !st.approved.lock().unwrap().contains(&abs) {
                return Err(ApiError::new(403, "That file was not handed over by Sturdy Editor"));
            }
            abs
        }
        None => match st.last_open.lock().unwrap().clone() {
            Some(abs) => abs,
            None => return ok(json!({})),
        },
    };
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    let bytes = tokio::fs::read(&abs).await.map_err(io_err)?;
    ok(json!({
        "path": abs.to_string_lossy(),
        "name": file_name(&abs),
        "content": String::from_utf8_lossy(&bytes),
        "mtime": mtime_tag(&meta),
        "bytes": meta.len(),
        "max_line": max_line_len(&bytes),
        "readonly": text_problem(&bytes).is_some(),
        "reason": text_problem(&bytes).unwrap_or(""),
    }))
}

/* ---------- last cursor position per file ----------
   The editor restores this when a tab is created or resumed (the app rebuilds suspended tabs from
   their cached draft). Only linked files are cached: an untitled document has no identity that can
   survive a relaunch, so the page never asks for it. The cache is a small JSON map on the helper's
   side, keyed by the absolute path, so it is shared by every tab and survives app restarts. */
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct CursorPos {
    pub pos: usize,
    #[serde(default)]
    pub anchor: Option<usize>,
    /// Raw scrollTop in CSS pixels (fallback when the line anchor is unavailable).
    #[serde(default)]
    pub scroll_top: Option<f64>,
    /// 0-based number of the line block at the top of the viewport.
    #[serde(default)]
    pub scroll_line: Option<usize>,
    /// Pixels scrolled past the top of that line block (negative while the top padding is visible).
    #[serde(default)]
    pub scroll_offset: Option<f64>,
}

fn cursors_file() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-cursors.json")
}

pub fn load_cursors() -> HashMap<String, CursorPos> {
    std::fs::read_to_string(cursors_file())
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_cursors(map: &HashMap<String, CursorPos>) {
    let _ = write_atomic(&cursors_file(), serde_json::to_string(map).unwrap_or_default().as_bytes());
}

#[derive(Deserialize, Default)]
struct CursorReq {
    path: Option<String>,
    pos: Option<usize>,
    anchor: Option<usize>,
    scroll_top: Option<f64>,
    scroll_line: Option<usize>,
    scroll_offset: Option<f64>,
}

/// Key of the cache entry: the absolute path, exactly like the link identity in the page, so two
/// tabs showing the same file restore the same cursor.
fn cursor_key(st: &AppState, path: Option<String>) -> Result<String, ApiError> {
    let p = path.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    Ok(abs.to_string_lossy().into_owned())
}

/// Returns `{ pos, anchor }`, or `{}` when the file has no cached position yet.
pub async fn get_cursor(State(st): St, req: Request) -> Res {
    let CursorReq { path, .. } = body(req).await?;
    let key = cursor_key(&st, path)?;
    let found = st.cursors.lock().unwrap().get(&key).copied();
    match found {
        Some(c) => ok(json!({
            "pos": c.pos,
            "anchor": c.anchor,
            "scroll_top": c.scroll_top,
            "scroll_line": c.scroll_line,
            "scroll_offset": c.scroll_offset,
        })),
        None => ok(json!({})),
    }
}

/// Stores the caret offset and selection anchor for one linked file. Writes the small cache file only
/// when the position really changed, so typing does not rewrite it on every debounce tick.
pub async fn set_cursor(State(st): St, req: Request) -> Res {
    let CursorReq { path, pos, anchor, scroll_top, scroll_line, scroll_offset } = body(req).await?;
    let key = cursor_key(&st, path)?;
    let pos = pos.ok_or_else(|| ApiError::new(400, "Missing cursor position"))?;
    let entry = CursorPos {
        pos,
        anchor,
        scroll_top: scroll_top.filter(|v| v.is_finite() && *v >= 0.0),
        scroll_line,
        scroll_offset: scroll_offset.filter(|v| v.is_finite()),
    };
    let mut map = st.cursors.lock().unwrap();
    if map.get(&key) != Some(&entry) {
        map.insert(key, entry);
        save_cursors(&map);
    }
    ok(json!({ "ok": true }))
}

/// The user clicked "Allow" in the page for one file outside the root folder.
pub async fn allow(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let p = path.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    match tokio::fs::metadata(&abs).await {
        Ok(m) if m.is_file() => {}
        Ok(_) => return Err(ApiError::new(400, "That path is not a file")),
        Err(e) => return Err(io_err(e)),
    }
    approve(&st, abs.clone());
    ok(json!({ "path": rel(&st.root, &abs) }))
}

pub async fn read(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = to_abs(&st, path)?;
    let meta = tokio::fs::metadata(&abs).await.ok().filter(|m| m.is_file() && m.len() <= MAX_FILE);
    if meta.is_none() {
        return Err(ApiError::new(404, "File not found or too large"));
    }
    let bytes = tokio::fs::read(&abs).await.map_err(io_err)?;
    ok(json!({
        "path": rel(&st.root, &abs),
        "name": file_name(&abs),
        "content": String::from_utf8_lossy(&bytes),
        "mtime": meta.map(|m| mtime_tag(&m)).unwrap_or_default(),
        "max_line": max_line_len(&bytes),
        "readonly": text_problem(&bytes).is_some(),
        "reason": text_problem(&bytes).unwrap_or(""),
    }))
}

/// Metadata is deliberately separate from `/api/read`: the page can choose the lightweight,
/// incremental path before a large file is copied through XPC and WebKit as one giant JSON value.
pub async fn file_meta(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = to_abs(&st, path)?;
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(ApiError::new(404, "File not found or too large"));
    }
    let bytes = tokio::fs::read(&abs).await.map_err(io_err)?;
    ok(json!({
        "path": rel(&st.root, &abs),
        "name": file_name(&abs),
        "bytes": meta.len(),
        "mtime": mtime_tag(&meta),
        "max_line": max_line_len(&bytes),
        "readonly": text_problem(&bytes).is_some(),
        "reason": text_problem(&bytes).unwrap_or(""),
    }))
}

/// Reads at most 1 MiB and ends on a UTF-8 boundary. `next` is the byte offset for the following
/// request. Text files are expected to be UTF-8; malformed bytes are replaced, matching `/api/read`.
pub async fn read_range(State(st): St, req: Request) -> Res {
    let ReadRangeReq { path, offset, length } = body(req).await?;
    let abs = to_abs(&st, path)?;
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(ApiError::new(404, "File not found or too large"));
    }
    let offset = offset.unwrap_or(0).min(meta.len());
    let wanted = length.unwrap_or(512 * 1024).clamp(4096, 1024 * 1024);
    let mut file = tokio::fs::File::open(&abs).await.map_err(io_err)?;
    file.seek(std::io::SeekFrom::Start(offset)).await.map_err(io_err)?;
    let remaining = (meta.len() - offset).min(wanted as u64 + 4) as usize;
    let mut buf = vec![0; remaining];
    let n = file.read(&mut buf).await.map_err(io_err)?;
    buf.truncate(n);
    let mut take = n.min(wanted);
    if let Err(err) = std::str::from_utf8(&buf[..take]) {
        // `None` means the final UTF-8 sequence is merely incomplete. End before it so the next
        // request begins with the complete scalar. Malformed bytes inside the file remain lossy,
        // matching the legacy whole-file endpoint.
        if err.error_len().is_none() { take = err.valid_up_to(); }
    }
    let content = String::from_utf8_lossy(&buf[..take]);
    let next = offset + take as u64;
    let problem = text_problem(&buf[..take]);
    ok(json!({
        "content": content,
        "offset": offset,
        "next": next,
        "done": next >= meta.len(),
        "max_line": max_line_len(&buf[..take]),
        "readonly": problem.is_some(),
        "reason": problem.unwrap_or(""),
    }))
}

#[derive(Deserialize, Default)]
struct LsReq {
    dir: Option<String>,
}

#[derive(Deserialize, Default)]
struct ExcludeReq {
    names: Option<Vec<String>>,
}

/// Replaces the Global Exclude list (folder/file names hidden from Folder Mode).
pub async fn set_excluded(State(st): St, req: Request) -> Res {
    let ExcludeReq { names } = body(req).await?;
    let mut set = std::collections::HashSet::new();
    for raw in names.unwrap_or_default() {
        let name = raw.trim();
        if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\\') {
            continue;
        }
        set.insert(name.to_string());
    }
    let list = {
        let mut guard = st.excluded.lock().unwrap_or_else(|e| e.into_inner());
        *guard = set;
        let mut names: Vec<String> = guard.iter().cloned().collect();
        names.sort();
        names
    };
    ok(json!({ "names": list }))
}

pub async fn ls(State(st): St, req: Request) -> Res {
    let LsReq { dir } = body(req).await?;
    let dir = dir.filter(|d| !d.is_empty()).unwrap_or_else(|| ".".into());
    let abs = to_abs_any(&st, Some(dir))?;
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_dir() {
        return Err(ApiError::new(400, "That path is not a folder"));
    }
    let excluded = st.excluded.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut entries: Vec<(bool, String)> = vec![]; // (is_dir, name)
    let mut rd = tokio::fs::read_dir(&abs).await.map_err(io_err)?;
    while let Some(ent) = rd.next_entry().await.map_err(io_err)? {
        let name = ent.file_name().to_string_lossy().into_owned();
        let Ok(ft) = ent.file_type().await else { continue };
        if ft.is_symlink() || excluded.contains(&name) {
            continue;
        }
        if ft.is_dir() {
            entries.push((true, name));
        } else if ft.is_file() && !name.starts_with('.') && has_allowed_ext(std::path::Path::new(&name)) {
            entries.push((false, name));
        }
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let at_root = abs == st.root;
    let parent = if at_root { Value::Null } else { Value::String(rel(&st.root, abs.parent().unwrap_or(&st.root))) };
    ok(json!({
        "dir": if at_root { String::new() } else { rel(&st.root, &abs) },
        "path": abs.to_string_lossy(),
        "parent": parent,
        "root": st.root.to_string_lossy(),
        "entries": entries.iter().map(|(d, n)| json!({
            "name": n,
            "type": if *d { "dir" } else { "file" },
            "path": abs.join(n).to_string_lossy(),
        })).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize, Default)]
struct SaveReq {
    path: Option<String>,
    content: Option<String>,
    overwrite: Option<bool>,
}

/// The whole save safety chain (per-path lock, text re-check of the bytes on disk, backup,
/// in-place write, sync, read-back verify), shared by /api/save, /api/saveas and the session
/// flush routes. Returns (path as shown to the client, bytes written, mtime tag).
async fn save_bytes(
    st: &Arc<AppState>,
    abs: PathBuf,
    content: Vec<u8>,
    save_as: bool,
    overwrite: bool,
) -> Result<(String, u64, String), ApiError> {
    let meta = tokio::fs::metadata(&abs).await.ok();
    let exists = meta.is_some();
    if !save_as && !exists {
        return Err(ApiError::new(404, "The linked file no longer exists"));
    }
    if save_as && exists && !overwrite {
        // The page asks the user, then retries with overwrite: true.
        let mut e = ApiError::new(409, "File already exists");
        e.extra.insert("exists".into(), Value::Bool(true));
        e.extra.insert("path".into(), Value::String(rel(&st.root, &abs)));
        return Err(e);
    }
    if meta.map(|m| m.is_dir()).unwrap_or(false) {
        return Err(ApiError::new(400, "That path is a folder"));
    }
    // Two Saves for the same file must never interleave. The map drops entries that nobody holds.
    let path_lock = {
        let mut locks = st.save_locks.lock().unwrap_or_else(|e| e.into_inner());
        if locks.len() > 64 {
            locks.retain(|_, v| Arc::strong_count(v) > 1);
        }
        locks
            .entry(abs.clone())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _save_guard = path_lock.lock().await;
    if let Some(parent) = abs.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(io_err)?;
    }
    match tokio::fs::read(&abs).await {
        Ok(previous) => {
            // Only ever replace a text file with text: a Save must not turn an image or a binary
            // into a half-written text file. Re-checked inside the lock, right before the write.
            if let Some(reason) = text_problem(&previous) {
                return Err(ApiError::new(409, format!("Not saved: {reason}. Save as… writes a new file instead.")));
            }
            let backup_path = abs.clone();
            let _ = tokio::task::spawn_blocking(move || write_backup(&backup_path, &previous)).await;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(io_err(e)),
    }
    // Written in place (not via rename) so symlinks, permissions and cloud-synced files keep working.
    let mut out = tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&abs)
        .await
        .map_err(io_err)?;
    out.write_all(&content).await.map_err(io_err)?;
    out.sync_all().await.map_err(io_err)?;
    drop(out);
    // read it back: only report success when the file on disk really holds the text
    let back = tokio::fs::read(&abs).await.map_err(io_err)?;
    if back != content {
        return Err(ApiError::new(500, "Verification failed: the file on disk does not match what was sent"));
    }
    let written = tokio::fs::metadata(&abs).await.ok();
    Ok((
        rel(&st.root, &abs),
        content.len() as u64,
        written.map(|m| mtime_tag(&m)).unwrap_or_default(),
    ))
}

async fn save_impl(st: Arc<AppState>, req: Request, save_as: bool) -> Res {
    let SaveReq { path, content, overwrite } = body(req).await?;
    let content = content.ok_or_else(|| ApiError::new(400, "Missing content"))?;
    let abs = to_abs(&st, path)?;
    let (path, bytes, mtime) = save_bytes(&st, abs, content.into_bytes(), save_as, overwrite.unwrap_or(false)).await?;
    ok(json!({ "ok": true, "path": path, "bytes": bytes, "mtime": mtime }))
}

/// Stat only — never reads content, no MAX_FILE cap: the chip panel shows the linked file's size.
pub async fn file_info(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = to_abs(&st, path)?;
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_file() {
        return Err(ApiError::new(404, "File not found"));
    }
    ok(json!({ "bytes": meta.len(), "mtime": mtime_tag(&meta) }))
}

/// Existence check for the name field: the page refuses a rename that would overwrite an existing
/// file or folder. Stat only — no content is read, and the same path policy as every other route applies.
pub async fn path_exists(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = to_abs_any(&st, path)?;
    let exists = tokio::fs::symlink_metadata(&abs).await.is_ok();
    ok(json!({ "exists": exists }))
}

/// Reveals a file or folder in Finder, selected. Same path policy as reading; macOS only, like the app.
pub async fn reveal(State(st): St, req: Request) -> Res {
    let PathReq { path } = body(req).await?;
    let abs = to_abs_any(&st, path)?;
    let _meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    let out = tokio::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(&abs)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(io_err)?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(ApiError::new(500, if msg.is_empty() { "Finder could not open the file".to_string() } else { msg }));
    }
    ok(json!({ "ok": true }))
}

/* ---------- Opening links from Edit / Compare / Preview ---------- */

fn url_scheme(s: &str) -> Option<String> {
    let idx = s.find(':')?;
    if idx == 0 {
        return None;
    }
    let scheme = &s[..idx];
    let mut chars = scheme.chars();
    if !chars.next()?.is_ascii_alphabetic() {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
        return None;
    }
    Some(scheme.to_ascii_lowercase())
}

/// Finds a heading whose slug matches `fragment`. Returns the slug and the heading's UTF-16
/// offset (the same coordinate system as the editor caret / preview render window).
fn find_heading(text: &str, fragment: &str) -> Option<(String, usize)> {
    let decoded = percent_decode_str(fragment).decode_utf8_lossy();
    let want = decoded.trim().to_lowercase();
    if want.is_empty() {
        return None;
    }
    let parser = Parser::new_ext(text, markdown_options()).into_offset_iter();
    let mut in_heading = false;
    let mut heading_text = String::new();
    let mut heading_start = 0usize;
    for (event, range) in parser {
        match event {
            Event::Start(Tag::Heading { .. }) => {
                in_heading = true;
                heading_text.clear();
                heading_start = range.start;
            }
            Event::End(TagEnd::Heading(_)) if in_heading => {
                let slug = heading_slug(&heading_text);
                if slug == want {
                    let offset = text.get(..heading_start).map(|s| s.encode_utf16().count()).unwrap_or(0);
                    return Some((slug, offset));
                }
                in_heading = false;
            }
            Event::Text(t) | Event::Code(t) if in_heading => heading_text.push_str(&t),
            Event::SoftBreak | Event::HardBreak if in_heading => heading_text.push(' '),
            _ => {}
        }
    }
    None
}

async fn open_with_system<T: AsRef<std::ffi::OsStr>>(arg: T) -> Result<(), ApiError> {
    let out = tokio::process::Command::new("/usr/bin/open")
        .arg(arg)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(io_err)?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(ApiError::new(500, if msg.is_empty() { "The system could not open the link".to_string() } else { msg }));
    }
    Ok(())
}

#[derive(Deserialize, Default)]
struct LinkOpenReq {
    client: Option<String>,
    href: Option<String>,
    #[serde(rename = "ref")]
    reference: Option<String>,
    text: Option<String>,
}

enum LinkResolved {
    Anchor { found: bool, slug: String, offset: usize },
    Target(String),
}

/// Resolves and opens a link target for Cmd+click in Edit/Compare and plain click in Preview.
/// `href` is a Markdown destination/autolink; `ref` is a reference-style label resolved against
/// the document's reference definitions. Fragments (`#heading`) are resolved to the heading slug
/// and UTF-16 offset without touching the DOM; external URLs and local files are handed to macOS.
pub async fn link_open(State(st): St, req: Request) -> Res {
    let LinkOpenReq { client, href, reference, text } = body(req).await?;
    let href_trim = href.unwrap_or_default().trim().to_string();
    let reference = reference.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    if reference.is_none() && href_trim.is_empty() {
        return Err(ApiError::new(400, "Missing link"));
    }
    let needs_text = reference.is_some() || href_trim.starts_with('#');
    let mut base_dir = st.root.clone();
    let mut session_rope: Option<ropey::Rope> = None;
    if let Some(c) = client.as_deref().filter(|c| valid_client(c)) {
        if let Ok(sess) = session_of(&st, c) {
            let state = sess.lock.lock().await;
            if let Some(p) = state.path.as_ref() {
                if let Some(parent) = p.parent() {
                    base_dir = parent.to_path_buf();
                }
            }
            if needs_text {
                session_rope = Some(state.rope.clone());
            }
        }
    }
    let resolved = if needs_text {
        let label = reference.clone();
        let href_for_block = if reference.is_none() { Some(href_trim.clone()) } else { None };
        let fallback_text = if session_rope.is_none() { text } else { None };
        tokio::task::spawn_blocking(move || -> Result<LinkResolved, ApiError> {
            let doc_text = match session_rope {
                Some(rope) => rope.to_string(),
                None => fallback_text.unwrap_or_default(),
            };
            let raw = if let Some(label) = label {
                let parser = Parser::new_ext(&doc_text, markdown_options());
                let normalized = label.split_whitespace().collect::<Vec<_>>().join(" ");
                parser
                    .reference_definitions()
                    .get(&normalized)
                    .map(|d| d.dest.to_string())
                    .ok_or_else(|| ApiError::new(404, "Link reference not found"))?
            } else {
                href_for_block.unwrap_or_default()
            };
            if raw.is_empty() {
                return Err(ApiError::new(400, "Missing link"));
            }
            if let Some(fragment) = raw.strip_prefix('#') {
                return Ok(match find_heading(&doc_text, fragment) {
                    Some((slug, offset)) => LinkResolved::Anchor { found: true, slug, offset },
                    None => LinkResolved::Anchor { found: false, slug: String::new(), offset: 0 },
                });
            }
            Ok(LinkResolved::Target(raw))
        })
        .await
        .map_err(|_| ApiError::new(500, "Link lookup failed"))??
    } else {
        LinkResolved::Target(href_trim.clone())
    };
    let raw = match resolved {
        LinkResolved::Anchor { found, slug, offset } => {
            return ok(if found {
                json!({ "kind": "anchor", "found": true, "slug": slug, "offset": offset })
            } else {
                json!({ "kind": "anchor", "found": false })
            });
        }
        LinkResolved::Target(raw) => raw,
    };
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("//") {
        let url = format!("https:{}", raw);
        open_with_system(&url).await?;
        return ok(json!({ "kind": "external", "url": url }));
    }
    if let Some(scheme) = url_scheme(&raw) {
        match scheme.as_str() {
            "http" | "https" | "mailto" | "tel" | "ftp" | "ftps" | "xmpp" => {
                open_with_system(&raw).await?;
                return ok(json!({ "kind": "external", "url": raw }));
            }
            "file" => { /* handled as a local path below */ }
            "javascript" | "data" | "vbscript" | "blob" | "about" => {
                return Err(ApiError::new(400, "Unsupported link"));
            }
            _ => { /* unknown scheme: fall through and try it as a local path */ }
        }
    } else if lower.starts_with("www.") {
        let url = format!("https://{}", raw);
        open_with_system(&url).await?;
        return ok(json!({ "kind": "external", "url": url }));
    } else if raw.contains('@') && !raw.contains('/') && !raw.contains('\\') && !raw.starts_with('.') {
        let url = format!("mailto:{}", raw);
        open_with_system(&url).await?;
        return ok(json!({ "kind": "external", "url": url }));
    }

    let mut path_part = raw.as_str();
    if lower.starts_with("file://") {
        path_part = &raw[7..];
        if let Some(rest) = path_part.strip_prefix("localhost") {
            if rest.starts_with('/') {
                path_part = rest;
            }
        }
    }
    let path_part = path_part.split(['#', '?']).next().unwrap_or("");
    if path_part.is_empty() {
        return Err(ApiError::new(400, "Missing file path"));
    }
    let decoded = percent_decode_str(path_part).decode_utf8_lossy().into_owned();
    let abs = paths::resolve(&base_dir, &decoded);
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_file() && !meta.is_dir() {
        return Err(ApiError::new(404, "File not found"));
    }
    open_with_system(&abs).await?;
    ok(json!({ "kind": "local", "path": abs.to_string_lossy() }))
}

/// Registers a project folder chosen by the user in the app's native Open panel. Requires the
/// native token (the page can never approve a folder by itself).
pub async fn project_open(State(st): St, req: Request) -> Res {
    require_native(&st, req.headers())?;
    let PathReq { path } = body(req).await?;
    let p = path.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    let meta = tokio::fs::metadata(&abs).await.map_err(io_err)?;
    if !meta.is_dir() {
        return Err(ApiError::new(400, "That path is not a folder"));
    }
    approve(&st, abs.clone());
    ok(json!({ "ok": true, "path": abs.to_string_lossy() }))
}

#[derive(Deserialize, Default)]
struct RenameReq {
    path: Option<String>,
    #[serde(rename = "newName")]
    new_name: Option<String>,
}

/// Why a name is not usable, or None. The character set is the strict, cross-platform one: a name
/// accepted here must be creatable on macOS, Linux and Windows. This is the single authority for
/// the rename field, the project tree and /api/rename.
fn name_chars_problem(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("Enter a file name");
    }
    if name == "." || name == ".." {
        return Some("That name is not allowed");
    }
    if name.chars().any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control()) {
        return Some("A file name cannot contain / \\ : * ? \" < > |");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("A file name cannot end with a dot or space");
    }
    None
}

/// The part the user typed (no extension): the page has always capped this at 200 characters.
fn base_problem(base: &str) -> Option<&'static str> {
    name_chars_problem(base)
        .or_else(|| (base.encode_utf16().count() > 200).then_some("That name is too long"))
}

/// A complete file name, as /api/rename receives it.
fn full_name_problem(name: &str) -> Option<&'static str> {
    name_chars_problem(name)
        .or_else(|| (name.encode_utf16().count() > 255).then_some("That name is too long"))
}

fn valid_entry_name(name: &str) -> Result<(), ApiError> {
    match full_name_problem(name) {
        Some(problem) => Err(ApiError::new(400, problem)),
        None => Ok(()),
    }
}

#[derive(Deserialize, Default)]
struct NameCheckReq {
    /// The existing file or folder whose folder is the target (the linked file, or the tree row).
    path: Option<String>,
    /// What the user typed, without the extension.
    base: Option<String>,
    /// The document extension, or empty when `base` is already a full name (project tree).
    ext: Option<String>,
}

/// Answers the rename field and the project tree: is this name usable, what file would it create,
/// and does that file already exist? One round trip replaces the page's own validation plus
/// /api/pathexists.
pub async fn name_check(State(st): St, req: Request) -> Res {
    let NameCheckReq { path, base, ext } = body(req).await?;
    let base = base.unwrap_or_default();
    let ext = ext.unwrap_or_default();
    let name = if ext.is_empty() { base.clone() } else { format!("{base}.{ext}") };
    // With an extension, `base` is the typed part (200-char cap) and `name` is the full file name.
    // Without one (the tree and the toolbar rename field), `base` is already the full name.
    let problem = if ext.is_empty() {
        full_name_problem(&name)
    } else {
        base_problem(&base).or_else(|| full_name_problem(&name))
    };
    if let Some(problem) = problem {
        return ok(json!({ "ok": false, "problem": problem }));
    }
    let abs = to_abs_any(&st, path)?;
    let dir = abs.parent().ok_or_else(|| ApiError::new(400, "Cannot rename this folder"))?;
    // `name` cannot contain a separator (checked above), so the join cannot escape the folder.
    let target = dir.join(&name);
    let exists = tokio::fs::symlink_metadata(&target).await.is_ok();
    ok(json!({
        "ok": true,
        "problem": "",
        "name": name,
        "path": target.to_string_lossy(),
        "exists": exists,
    }))
}

/// True when `path` is `base` or lies inside it.
fn same_or_under(path: &std::path::Path, base: &std::path::Path) -> bool {
    path == base || path.starts_with(base)
}

/// Moves an approved path (and, for folders, everything under it) to the new location.
fn rekey_approved(st: &AppState, old: &std::path::Path, new: &std::path::Path, is_dir: bool) {
    let mut ap = st.approved.lock().unwrap();
    let mut changed = false;
    let old_entries: Vec<PathBuf> = ap.iter().cloned().collect();
    for entry in old_entries {
        if entry == old || (is_dir && entry.starts_with(old)) {
            let suffix = entry.strip_prefix(old).unwrap_or(std::path::Path::new(""));
            ap.remove(&entry);
            ap.insert(new.join(suffix));
            changed = true;
        }
    }
    drop(ap);
    if changed {
        save_approved(st);
    }
}

fn drop_approved_under(st: &AppState, target: &std::path::Path, is_dir: bool) {
    let mut ap = st.approved.lock().unwrap();
    let before = ap.len();
    ap.retain(|entry| !(entry == target || (is_dir && entry.starts_with(target))));
    let changed = ap.len() != before;
    drop(ap);
    if changed {
        save_approved(st);
    }
}

/// Real filesystem rename for a file or folder. Open document sessions, journals, cursors and
/// remembered permissions are re-keyed so every tab follows the new path.
pub async fn rename_path(State(st): St, req: Request) -> Res {
    let RenameReq { path, new_name } = body(req).await?;
    let abs = to_abs_any(&st, path)?;
    let new_name = new_name.unwrap_or_default();
    valid_entry_name(&new_name)?;
    let meta = tokio::fs::symlink_metadata(&abs).await.map_err(io_err)?;
    let is_dir = meta.is_dir();
    if !is_dir && !has_allowed_ext(std::path::Path::new(&new_name)) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    let parent = abs.parent().ok_or_else(|| ApiError::new(400, "Cannot rename this folder"))?;
    let target = parent.join(&new_name);
    if target == abs {
        return ok(json!({
            "ok": true,
            "path": rel(&st.root, &abs),
            "abs": abs.to_string_lossy(),
            "name": new_name,
        }));
    }
    if tokio::fs::symlink_metadata(&target).await.is_ok() {
        let mut e = ApiError::new(409, "A file or folder with that name already exists");
        e.extra.insert("exists".into(), Value::Bool(true));
        return Err(e);
    }
    tokio::fs::rename(&abs, &target).await.map_err(io_err)?;

    // Re-key live document sessions and their journals.
    let sessions = st.sessions.lock().unwrap_or_else(|e| e.into_inner()).all();
    for sess in sessions {
        let mut state = sess.lock.lock().await;
        let Some(cur) = state.path.clone() else { continue };
        if same_or_under(&cur, &abs) {
            let suffix = cur.strip_prefix(&abs).unwrap_or(std::path::Path::new(""));
            let next = target.join(suffix);
            let old_journal = state.journal.clone();
            let new_journal = docsession::journal_path(&sess.client, Some(&next));
            if old_journal != new_journal {
                let _ = tokio::fs::create_dir_all(docsession::drafts_dir()).await;
                let _ = tokio::fs::rename(&old_journal, &new_journal).await;
            }
            state.path = Some(next);
            state.journal = new_journal;
        }
    }

    // Re-key remembered cursor positions.
    {
        let old_s = abs.to_string_lossy().into_owned();
        let new_s = target.to_string_lossy().into_owned();
        let mut map = st.cursors.lock().unwrap();
        let mut changed = false;
        let keys: Vec<String> = map.keys().cloned().collect();
        for key in keys {
            let matches = key == old_s || (is_dir && key.starts_with(&format!("{old_s}/")));
            if matches {
                if let Some(pos) = map.remove(&key) {
                    let next = if key == old_s { new_s.clone() } else { format!("{new_s}{}", &key[old_s.len()..]) };
                    map.insert(next, pos);
                    changed = true;
                }
            }
        }
        if changed {
            save_cursors(&map);
        }
    }

    rekey_approved(&st, &abs, &target, is_dir);
    {
        let mut last = st.last_open.lock().unwrap();
        if let Some(p) = last.clone() {
            if same_or_under(&p, &abs) {
                let suffix = p.strip_prefix(&abs).unwrap_or(std::path::Path::new(""));
                *last = Some(target.join(suffix));
            }
        }
    }
    ok(json!({
        "ok": true,
        "path": rel(&st.root, &target),
        "abs": target.to_string_lossy(),
        "name": new_name,
        "isDir": is_dir,
    }))
}

#[derive(Deserialize, Default)]
struct TrashReq {
    path: Option<String>,
}

fn trash_script() -> &'static str {
    r#"ObjC.import('Foundation');
function run(argv) {
  var url = $.NSURL.fileURLWithPath(argv[0]);
  var resulting = Ref();
  var err = Ref();
  var ok = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(url, resulting, err);
  if (!ok) {
    var msg = 'Could not move to Trash';
    try { msg = ObjC.unwrap(err[0].localizedDescription) || msg; } catch (e) {}
    throw msg;
  }
  return 'ok';
}"#
}

/// Moves a file or folder to the macOS Trash and drops its live sessions/journals/cursors.
pub async fn trash_path(State(st): St, req: Request) -> Res {
    let TrashReq { path } = body(req).await?;
    let abs = to_abs_any(&st, path)?;
    let meta = tokio::fs::symlink_metadata(&abs).await.map_err(io_err)?;
    let is_dir = meta.is_dir();
    if abs == st.root {
        return Err(ApiError::new(400, "Cannot delete the root folder"));
    }
    let out = tokio::process::Command::new("/usr/bin/osascript")
        .arg("-l")
        .arg("JavaScript")
        .arg("-e")
        .arg(trash_script())
        .arg(&abs)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(io_err)?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(ApiError::new(500, if msg.is_empty() { "Could not move to Trash".to_string() } else { msg }));
    }

    // Drop sessions and journals for the deleted path (and anything inside a deleted folder).
    let sessions = st.sessions.lock().unwrap_or_else(|e| e.into_inner()).all();
    let mut drop_clients = Vec::new();
    for sess in sessions {
        let state = sess.lock.lock().await;
        if let Some(cur) = &state.path {
            if same_or_under(cur, &abs) {
                let _ = tokio::fs::remove_file(&state.journal).await;
                drop_clients.push(sess.client.clone());
            }
        }
    }
    if !drop_clients.is_empty() {
        let mut map = st.sessions.lock().unwrap_or_else(|e| e.into_inner());
        for c in drop_clients {
            map.remove(&c);
        }
    }

    {
        let old_s = abs.to_string_lossy().into_owned();
        let mut map = st.cursors.lock().unwrap();
        let before = map.len();
        map.retain(|key, _| !(key == &old_s || (is_dir && key.starts_with(&format!("{old_s}/")))));
        let changed = map.len() != before;
        drop(map);
        if changed {
            let map = st.cursors.lock().unwrap();
            save_cursors(&map);
        }
    }
    drop_approved_under(&st, &abs, is_dir);
    {
        let mut last = st.last_open.lock().unwrap();
        if let Some(p) = last.clone() {
            if same_or_under(&p, &abs) {
                *last = None;
            }
        }
    }
    ok(json!({ "ok": true, "isDir": is_dir }))
}

/* ---------- syntax colouring (see highlight.rs) ---------- */
/// Colouring never runs on the request thread, and never more than one job at a time: it can be busy for a
/// moment on a huge file, but it can never starve save / read, which use other blocking threads.
/// Only whole-text colouring is left (the preview's code blocks): the editor colours itself with
/// CodeMirror 6 now, so the incremental /api/hl/sync session protocol is gone.
fn hl_gate() -> &'static tokio::sync::Semaphore {
    static G: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    G.get_or_init(|| tokio::sync::Semaphore::new(1))
}

#[derive(Deserialize)]
struct HlBlocksReq {
    items: Vec<crate::highlight::BlockReq>,
}

/// Whole texts without a session: preview code blocks (```rust fences and so on).
pub async fn hl_blocks(req: Request) -> Res {
    let HlBlocksReq { items } = body(req).await?;
    let _permit = hl_gate().acquire().await.map_err(|_| ApiError::new(500, "Highlight failed"))?;
    let results = tokio::task::spawn_blocking(move || crate::highlight::blocks(items))
        .await
        .map_err(|_| ApiError::new(500, "Highlight failed"))?;
    ok(json!({ "results": results }))
}

/* ---------- standalone HTML export ---------- */
const EXPORT_CSS: &str = r#"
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
.prose th,.prose td{border:1px solid #dde1e8;padding:7px 12px;text-align:left;overflow-wrap:break-word}.prose th{background:#eceff5;white-space:nowrap}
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
.token.macro,.token.attribute,.token.annotation,.token.lifetime-annotation,.token.label,.token.directive{color:#946a00}
.token.bold{font-weight:700}.token.italic{font-style:italic}.token.interpolation-punctuation,.token.coord{color:#3b6ea5}
.token.important,.token.bold{font-weight:700}"#;

fn form_decode(s: &str) -> String {
    let plus_as_space = s.replace('+', " ");
    percent_decode_str(&plus_as_space).decode_utf8_lossy().into_owned()
}

fn form_field(body: &str, wanted: &str) -> Option<String> {
    body.split('&').find_map(|part| {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        (form_decode(key) == wanted).then(|| form_decode(value))
    })
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn download_filename(s: &str) -> String {
    let mut name: String = s
        .trim()
        .replace(['\\', '/', '"', ':', '*', '?', '<', '>', '|'], "-")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    if name.is_empty() {
        name = "export".into();
    }
    if !name.to_ascii_lowercase().ends_with(".html") {
        name.push_str(".html");
    }
    name
}

/// Builds the standalone document on the helper and returns it as an attachment. The webview sends
/// the already-sanitized preview fragment through a form submission, so no full HTML string or Blob
/// is materialized in JavaScript during export.
pub async fn export(State(_st): St, req: Request) -> Res {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_BODY)
        .await
        .map_err(|_| ApiError::new(413, "File too large"))?;
    let form = std::str::from_utf8(&bytes).map_err(|_| ApiError::new(400, "Invalid form"))?;
    let body_html = form_field(form, "body").ok_or_else(|| ApiError::new(400, "Missing body"))?;
    let title = form_field(form, "title").unwrap_or_else(|| "untitled".into());
    let filename = download_filename(&form_field(form, "filename").unwrap_or_else(|| format!("{title}.html")));

    let mut doc = String::with_capacity(body_html.len() + EXPORT_CSS.len() + title.len() + 256);
    doc.push_str("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n");
    doc.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>");
    doc.push_str(&html_escape(&title));
    doc.push_str("</title>\n<style>");
    doc.push_str(EXPORT_CSS);
    doc.push_str("</style>\n</head>\n<body>\n<article class=\"prose\">\n");
    doc.push_str(&body_html);
    doc.push_str("\n</article>\n</body>\n</html>\n");

    let ascii_name: String = filename
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect();
    let encoded = utf8_percent_encode(&filename, FILENAME_ENCODE_SET);
    let disposition = HeaderValue::from_str(&format!(
        "attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{encoded}"
    ))
    .map_err(|_| ApiError::new(500, "Invalid export filename"))?;
    let mut r = doc.into_response();
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CONTENT_DISPOSITION, disposition);
    Ok(no_store(r))
}

pub async fn save(State(st): St, req: Request) -> Res {
    save_impl(st, req, false).await
}
pub async fn save_as(State(st): St, req: Request) -> Res {
    save_impl(st, req, true).await
}

/* ---------- live document sessions (see docsession.rs) ---------- */

/// A per-tab id the page generates once and keeps in localStorage. It identifies the session
/// across reloads, tab suspension and helper restarts.
fn valid_client(c: &str) -> bool {
    !c.is_empty() && c.len() <= 128 && !c.chars().any(char::is_control)
}

fn session_of(st: &AppState, client: &str) -> Result<Arc<docsession::DocSession>, ApiError> {
    if !valid_client(client) {
        return Err(ApiError::new(400, "Invalid client id"));
    }
    st.sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(client)
        .ok_or_else(|| ApiError::new(409, "No session for this tab"))
}

fn resync() -> Res {
    ok(json!({ "resync": true }))
}

fn history_path(client: &str) -> PathBuf {
    docsession::drafts_dir().join(format!("{}.history", fnv1a_hex(client)))
}

#[derive(Deserialize, Default)]
struct HistoryReq {
    client: Option<String>,
    json: Option<String>,
}

/// Stores (or, with an empty `json`, drops) this tab's cached undo history. The page builds the
/// JSON; the helper only writes it, so the synchronous localStorage copy leaves the main thread.
pub async fn doc_set_history(State(_st): St, req: Request) -> Res {
    let HistoryReq { client, json } = body(req).await?;
    let client = client
        .filter(|c| valid_client(c))
        .ok_or_else(|| ApiError::new(400, "Invalid client id"))?;
    let path = history_path(&client);
    let Some(json) = json.filter(|j| !j.is_empty()) else {
        let _ = tokio::fs::remove_file(&path).await;
        return ok(json!({ "ok": true }));
    };
    // Same guard as the page's own (UTF-16 code units, like JS string length): this is a
    // convenience, never the document.
    if json.encode_utf16().count() > 1_500_000 {
        return Err(ApiError::new(413, "History too large"));
    }
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(docsession::drafts_dir())?;
        write_atomic(&path, json.as_bytes())
    })
    .await
    .map_err(|_| ApiError::new(500, "History write failed"))?
    .map_err(io_err)?;
    ok(json!({ "ok": true }))
}

#[derive(Deserialize, Default)]
struct DocOpenReq {
    client: Option<String>,
    path: Option<String>,
    /// Discard any journal for this client+path and open the file as it is on disk (the page
    /// reopens the same file in a tab after the user confirmed discarding unsaved changes).
    fresh: Option<bool>,
    /// Copy the live draft (mirror + flushed baseline) from another tab's session for the same
    /// path. Used by "Open in new tab" so the new tab resumes unsaved edits too.
    #[serde(rename = "cloneFrom")]
    clone_from: Option<String>,
}

/// Opens (or resumes) the session for one tab. With `path`: reads the file through the same
/// policy as /api/read (OPEN_LIMIT instead of MAX_FILE), normalizes it like the page does and
/// sets `crlf` from the raw bytes. Without `path`: an unlinked draft whose journal IS the
/// draft. A journal with unflushed entries resumes the mirror exactly where it was acked.
pub async fn doc_open(State(st): St, req: Request) -> Res {
    let DocOpenReq { client, path, fresh, clone_from } = body(req).await?;
    let client = client
        .filter(|c| valid_client(c))
        .ok_or_else(|| ApiError::new(400, "Invalid client id"))?;
    let abs = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => Some(to_abs(&st, Some(p))?),
        None => None,
    };

    // The file the session is linked to (missing file = unlinked/deleted: recovery decides).
    let mut file: Option<docsession::FileBase> = None;
    let (bytes, mtime, max_line, readonly, reason) = match &abs {
        Some(p) => {
            let meta = tokio::fs::metadata(p).await.map_err(io_err)?;
            if !meta.is_file() {
                return Err(ApiError::new(400, "That path is not a file"));
            }
            if meta.len() > docsession::OPEN_LIMIT {
                return Err(ApiError::new(
                    413,
                    format!(
                        "This file is {} MB; the largest file that opens is {} MB",
                        meta.len() / (1024 * 1024),
                        docsession::OPEN_LIMIT / (1024 * 1024)
                    ),
                ));
            }
            let raw = tokio::fs::read(p).await.map_err(io_err)?;
            let problem = text_problem(&raw);
            let crlf = raw.windows(2).any(|w| w == b"\r\n");
            let rope =
                ropey::Rope::from_str(&docsession::normalize_text(&String::from_utf8_lossy(&raw)));
            file = Some((mtime_tag(&meta), meta.len(), rope, crlf));
            (
                meta.len(),
                mtime_tag(&meta),
                max_line_len(&raw),
                problem.is_some(),
                problem.unwrap_or("").to_string(),
            )
        }
        None => (0, String::new(), 0, false, String::new()),
    };

    // "Open in new tab": clone the source tab's live draft (or its journal) instead of starting
    // from disk, so unsaved edits follow the user into the new tab.
    if let Some(source) = clone_from.filter(|s| valid_client(s) && *s != client) {
        let mut cloned: Option<(ropey::Rope, ropey::Rope, u64, bool, String, u64, String)> = None;
        let src = st.sessions.lock().unwrap_or_else(|e| e.into_inner()).get(&source);
        if let Some(src_sess) = src {
            let state = src_sess.lock.lock().await;
            if state.path == abs {
                cloned = Some((
                    state.rope.clone(),
                    state.baseline_rope.clone(),
                    state.rev,
                    state.crlf,
                    state.base_mtime.clone(),
                    state.base_bytes,
                    state.base_hash.clone(),
                ));
            }
        }
        if cloned.is_none() {
            // The source tab may be suspended/evicted: recover its journal directly.
            let source2 = source.clone();
            let abs2 = abs.clone();
            let file2 = file.clone();
            let recovered = tokio::task::spawn_blocking(move || {
                docsession::recover(&source2, abs2.as_deref(), file2)
            })
            .await
            .map_err(|_| ApiError::new(500, "Session recovery failed"))?;
            let baseline = file.as_ref().map(|(_, _, r, _)| r.clone()).unwrap_or_default();
            let base_hash = docsession::rope_hash(&baseline);
            cloned = Some((
                recovered.rope,
                baseline,
                recovered.rev,
                recovered.crlf,
                file.as_ref().map(|(m, _, _, _)| m.clone()).unwrap_or_default(),
                file.as_ref().map(|(_, b, _, _)| *b).unwrap_or(0),
                base_hash,
            ));
        }
        if let Some((rope, baseline_rope, rev, crlf, base_mtime, base_bytes, base_hash)) = cloned {
            let journal = docsession::journal_path(&client, abs.as_deref());
            let journal2 = journal.clone();
            let client2 = client.clone();
            let abs3 = abs.clone();
            let rope2 = rope.clone();
            let baseline2 = baseline_rope.clone();
            let mtime2 = base_mtime.clone();
            let hash2 = base_hash.clone();
            tokio::task::spawn_blocking(move || {
                docsession::journal_snapshot(
                    &journal2,
                    &client2,
                    abs3.as_deref(),
                    rev,
                    &rope2,
                    &baseline2,
                    crlf,
                    &mtime2,
                    base_bytes,
                    &hash2,
                )
            })
            .await
            .map_err(|_| ApiError::new(500, "Snapshot failed"))?
            .map_err(io_err)?;
            let dirty = rope != baseline_rope;
            let sess = Arc::new(docsession::DocSession {
                client: client.clone(),
                lock: tokio::sync::Mutex::new(docsession::SessionState {
                    path: abs.clone(),
                    journal,
                    rev,
                    rope: rope.clone(),
                    baseline_rope,
                    crlf,
                    base_mtime,
                    base_bytes,
                    base_hash,
                }),
            });
            st.sessions.lock().unwrap_or_else(|e| e.into_inner()).put(sess);
            // Cached undo history from the last suspension (disposable; the page consumes it).
            let history = tokio::fs::read_to_string(history_path(&client)).await.ok();
            return ok(json!({
                "rev": rev,
                "bytes": rope.len_bytes() as u64,
                "len": rope.len_utf16_cu(),
                "file_bytes": bytes,
                "crlf": crlf,
                "mtime": mtime,
                "max_line": max_line,
                "readonly": readonly,
                "reason": reason,
                "resumed": dirty,
                "dirty": dirty,
                "diskChanged": false,
                "path": abs.as_ref().map(|p| rel(&st.root, p)).unwrap_or_default(),
                "name": abs.as_ref().map(|p| file_name(p)).unwrap_or_default(),
                "history": history,
            }));
        }
    }

    let (client2, abs2) = (client.clone(), abs.clone());
    let fresh = fresh.unwrap_or(false);
    let file_for_recover = file.clone();
    let rec = tokio::task::spawn_blocking(move || {
        docsession::gc_journals(&docsession::journal_path(&client2, abs2.as_deref()));
        if fresh {
            let _ = std::fs::remove_file(docsession::journal_path(&client2, abs2.as_deref()));
        }
        docsession::recover(&client2, abs2.as_deref(), file_for_recover)
    })
    .await
    .map_err(|_| ApiError::new(500, "Session recovery failed"))?;

    let base_mtime = file.as_ref().map(|(m, _, _, _)| m.clone()).unwrap_or_default();
    let base_bytes = file.as_ref().map(|(_, b, _, _)| *b).unwrap_or(0);
    let baseline_rope = file.as_ref().map(|(_, _, rope, _)| rope.clone()).unwrap_or_default();
    let base_hash = docsession::rope_hash(&baseline_rope);
    let sess = Arc::new(docsession::DocSession {
        client: client.clone(),
        lock: tokio::sync::Mutex::new(docsession::SessionState {
            path: abs.clone(),
            journal: docsession::journal_path(&client, abs.as_deref()),
            rev: rec.rev,
            rope: rec.rope.clone(),
            // the flushed baseline: the file as it was opened, or the mirror at the last flush
            baseline_rope: baseline_rope.clone(),
            crlf: rec.crlf,
            base_mtime: base_mtime.clone(),
            base_bytes,
            base_hash,
        }),
    });
    st.sessions.lock().unwrap_or_else(|e| e.into_inner()).put(sess);
    // Cached undo history from the last suspension (disposable; the page consumes it).
    let history = tokio::fs::read_to_string(history_path(&client)).await.ok();
    // Content-compared, exactly like /api/doc/dirty and Compare: identical content is clean no
    // matter how many journal entries or external touches it took to get there.
    let dirty = rec.rope != baseline_rope;
    ok(json!({
        "rev": rec.rev,
        // The mirror's size and UTF-16 length: the page uses them for chunked reads, lean-mode
        // decisions and delta reconciliation. The disk file may differ while a draft is resumed.
        "bytes": rec.rope.len_bytes() as u64,
        "len": rec.rope.len_utf16_cu(),
        "file_bytes": bytes,
        "crlf": rec.crlf,
        "mtime": mtime,
        "max_line": max_line,
        "readonly": readonly,
        "reason": reason,
        "resumed": rec.resumed,
        "dirty": dirty,
        "diskChanged": rec.disk_changed,
        "path": abs.as_ref().map(|p| rel(&st.root, p)).unwrap_or_default(),
        "name": abs.as_ref().map(|p| file_name(p)).unwrap_or_default(),
        "history": history,
    }))
}

#[derive(Deserialize, Default)]
struct DocDeltaReq {
    client: Option<String>,
    rev: Option<u64>,
    edits: Option<Vec<docsession::Edit>>,
    len: Option<usize>,
}

/// Applies one burst of edits to the mirror at `rev`, appends the entry to the journal and
/// fsyncs it, then acks the new rev. Any problem (stale rev, bad offsets, length mismatch,
/// journal failure) answers `{ resync: true }` with the mirror untouched.
pub async fn doc_delta(State(st): St, req: Request) -> Res {
    let DocDeltaReq { client, rev, edits, len } = body(req).await?;
    let client = client.unwrap_or_default();
    let Ok(sess) = session_of(&st, &client) else {
        return resync();
    };
    let rev = rev.unwrap_or(u64::MAX);
    let edits = edits.unwrap_or_default();
    let want_len = len.unwrap_or(usize::MAX);

    let mut state = sess.lock.lock().await;
    if state.rev != rev {
        return resync();
    }
    let new_rev = state.rev + 1;
    let rope = state.rope.clone();
    let (path, journal, base_mtime, base_bytes, base_hash, crlf) =
        (state.path.clone(), state.journal.clone(), state.base_mtime.clone(), state.base_bytes, state.base_hash.clone(), state.crlf);

    let client2 = sess.client.clone();
    let applied = tokio::task::spawn_blocking(move || -> std::io::Result<Result<ropey::Rope, ()>> {
        let mut rope = rope;
        if !docsession::apply_edits(&mut rope, &edits) {
            return Ok(Err(()));
        }
        if rope.len_utf16_cu() != want_len {
            return Ok(Err(()));
        }
        docsession::journal_entry(&journal, &client2, path.as_deref(), new_rev, &edits, &base_mtime, base_bytes, &base_hash, crlf)?;
        Ok(Ok(rope))
    })
    .await
    .map_err(|_| ApiError::new(500, "Delta failed"))?;

    let Ok(Ok(rope)) = applied else {
        return resync();
    };
    state.rope = rope;
    state.rev = new_rev;
    ok(json!({ "rev": new_rev }))
}

/// One UTF-8 chunk of a rope, ending on a char boundary. `next` is the byte offset for the
/// following request; `done` says the rope is exhausted.
fn rope_chunk(rope: &ropey::Rope, offset: u64, length: usize) -> (String, u64, bool) {
    let len = rope.len_bytes();
    let offset = (offset as usize).min(len);
    let mut end = (offset + length).min(len);
    let start = rope.char_to_byte(rope.byte_to_char(end));
    if start < end {
        end = start;
    }
    let content = rope.get_byte_slice(offset..end).map(|s| s.to_string()).unwrap_or_default();
    (content, end as u64, end >= len)
}

#[derive(Deserialize, Default)]
struct DocTextReq {
    client: Option<String>,
    offset: Option<u64>,
    length: Option<usize>,
}

/// Chunked read of the mirror (read_range shape): at most 1 MiB of UTF-8, ending on a char
/// boundary; `next` is the byte offset for the following request.
pub async fn doc_text(State(st): St, req: Request) -> Res {
    let DocTextReq { client, offset, length } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let state = sess.lock.lock().await;
    let rope = state.rope.clone();
    drop(state);
    let offset = offset.unwrap_or(0);
    let wanted = length.unwrap_or(1024 * 1024).clamp(4096, 1024 * 1024);
    let out = tokio::task::spawn_blocking(move || rope_chunk(&rope, offset, wanted))
        .await
        .map_err(|_| ApiError::new(500, "Read failed"))?;
    ok(json!({ "content": out.0, "next": out.1, "done": out.2 }))
}

#[derive(Deserialize, Default)]
struct DocBaselineReq {
    client: Option<String>,
    offset: Option<u64>,
    length: Option<usize>,
}

/// Chunked read of the flushed baseline — the file as opened, or the mirror at the last flush.
/// Compare's right pane uses this instead of re-reading the file and normalizing it in the page;
/// it is by construction the same text /api/doc/diff compares against.
pub async fn doc_baseline(State(st): St, req: Request) -> Res {
    let DocBaselineReq { client, offset, length } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let rope = sess.lock.lock().await.baseline_rope.clone();
    let offset = offset.unwrap_or(0);
    let wanted = length.unwrap_or(1024 * 1024).clamp(4096, 1024 * 1024);
    let out = tokio::task::spawn_blocking(move || rope_chunk(&rope, offset, wanted))
        .await
        .map_err(|_| ApiError::new(500, "Read failed"))?;
    ok(json!({ "content": out.0, "next": out.1, "done": out.2 }))
}

#[derive(Deserialize, Default)]
struct DocClientReq {
    client: Option<String>,
}

/// Caches the whole mirror as a snapshot line in the journal (and rotates the entries away).
/// Called when a tab is suspended: the journal then holds the complete draft — the "cached
/// whole version" — so recovery works even if the file later changes on disk.
pub async fn doc_snapshot(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let Ok(sess) = session_of(&st, &client) else {
        return resync();
    };
    let state = sess.lock.lock().await;
    let (rev, rope, baseline, crlf, base_mtime, base_bytes, base_hash, path, journal) = (
        state.rev,
        state.rope.clone(),
        state.baseline_rope.clone(),
        state.crlf,
        state.base_mtime.clone(),
        state.base_bytes,
        state.base_hash.clone(),
        state.path.clone(),
        state.journal.clone(),
    );
    let client2 = sess.client.clone();
    tokio::task::spawn_blocking(move || {
        docsession::journal_snapshot(&journal, &client2, path.as_deref(), rev, &rope, &baseline, crlf, &base_mtime, base_bytes, &base_hash)
    })
    .await
    .map_err(|_| ApiError::new(500, "Snapshot failed"))?
    .map_err(io_err)?;
    ok(json!({ "rev": rev }))
}

#[derive(Deserialize, Default)]
struct DocCloseReq {
    client: Option<String>,
    /// Close the session for this path instead of the client's current one (the page cleans
    /// up the previous document's journal after switching files in the same tab).
    path: Option<String>,
}

/// Ends a session (document switched away or tab closed): the in-memory session and its
/// journal are dropped. Suspending a tab does NOT close it.
pub async fn doc_close(State(st): St, req: Request) -> Res {
    let DocCloseReq { client, path } = body(req).await?;
    let client = client.unwrap_or_default();
    if !valid_client(&client) {
        return Err(ApiError::new(400, "Invalid client id"));
    }
    let journal = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => {
            let abs = to_abs(&st, Some(p))?;
            let sess = st.sessions.lock().unwrap_or_else(|e| e.into_inner()).get(&client);
            // only drop the live session when it really is the one being closed
            if let Some(sess) = sess {
                let sp = sess.lock.lock().await.path.clone();
                if sp.as_deref() == Some(abs.as_path()) {
                    st.sessions.lock().unwrap_or_else(|e| e.into_inner()).remove(&client);
                }
            }
            docsession::journal_path(&client, Some(&abs))
        }
        None => {
            let sess = st.sessions.lock().unwrap_or_else(|e| e.into_inner()).remove(&client);
            match sess {
                Some(s) => s.lock.lock().await.journal.clone(),
                None => docsession::journal_path(&client, None),
            }
        }
    };
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::remove_file(&journal);
    })
    .await
    .map_err(|_| ApiError::new(500, "Close failed"))?;
    ok(json!({ "ok": true }))
}

/// Words/chars/lines straight from the mirror: the page never serializes the document for the
/// status line. `chars` is UTF-16 code units, like api::text_stats.
pub async fn doc_stats(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let rope = sess.lock.lock().await.rope.clone();
    let (words, chars, lines) = tokio::task::spawn_blocking(move || docsession::rope_stats(&rope))
        .await
        .map_err(|_| ApiError::new(500, "Stats failed"))?;
    ok(json!({ "words": words, "chars": chars, "lines": lines }))
}

/// Unsaved = the mirror differs from the flushed baseline (content-compared on the helper, so
/// undoing back to the original clears it).
pub async fn doc_dirty(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let state = sess.lock.lock().await;
    let (rope, baseline) = (state.rope.clone(), state.baseline_rope.clone());
    drop(state);
    let dirty = tokio::task::spawn_blocking(move || rope != baseline)
        .await
        .map_err(|_| ApiError::new(500, "Dirty check failed"))?;
    ok(json!({ "dirty": dirty }))
}

/* ---------- disk-change checks on tab/app resume ---------- */

struct DiskFile {
    rope: ropey::Rope,
    crlf: bool,
    mtime: String,
    bytes: u64,
    max_line: usize,
    readonly: bool,
    reason: String,
    hash: String,
}

async fn read_disk_file(path: &std::path::Path) -> Result<DiskFile, ApiError> {
    let meta = tokio::fs::metadata(path).await.map_err(io_err)?;
    if !meta.is_file() {
        return Err(ApiError::new(400, "That path is not a file"));
    }
    if meta.len() > docsession::OPEN_LIMIT {
        return Err(ApiError::new(
            413,
            format!(
                "This file is {} MB; the largest file that opens is {} MB",
                meta.len() / (1024 * 1024),
                docsession::OPEN_LIMIT / (1024 * 1024)
            ),
        ));
    }
    let raw = tokio::fs::read(path).await.map_err(io_err)?;
    let mtime = mtime_tag(&meta);
    let bytes = meta.len();
    let (rope, crlf, max_line, readonly, reason, hash) = tokio::task::spawn_blocking(move || {
        let problem = text_problem(&raw);
        let crlf = raw.windows(2).any(|w| w == b"\r\n");
        let text = docsession::normalize_text(&String::from_utf8_lossy(&raw));
        let rope = ropey::Rope::from_str(&text);
        let hash = docsession::rope_hash(&rope);
        let max_line = max_line_len(&raw);
        (rope, crlf, max_line, problem.is_some(), problem.unwrap_or("").to_string(), hash)
    })
    .await
    .map_err(|_| ApiError::new(500, "Read failed"))?;
    Ok(DiskFile { rope, crlf, mtime, bytes, max_line, readonly, reason, hash })
}

fn apply_disk_reload_state(state: &mut docsession::SessionState, disk: &DiskFile) {
    state.rope = disk.rope.clone();
    state.baseline_rope = disk.rope.clone();
    state.rev = 0;
    state.crlf = disk.crlf;
    state.base_mtime = disk.mtime.clone();
    state.base_bytes = disk.bytes;
    state.base_hash = disk.hash.clone();
}

fn disk_reload_json(st: &AppState, path: &std::path::Path, disk: &DiskFile, changed: bool) -> Value {
    json!({
        "changed": changed,
        "dirty": false,
        "reloaded": true,
        "rev": 0,
        "bytes": disk.rope.len_bytes() as u64,
        "len": disk.rope.len_utf16_cu(),
        "file_bytes": disk.bytes,
        "crlf": disk.crlf,
        "mtime": disk.mtime,
        "max_line": disk.max_line,
        "readonly": disk.readonly,
        "reason": disk.reason,
        "resumed": false,
        "path": rel(&st.root, path),
        "name": file_name(path),
    })
}

/// Called when a tab resumes (tab switch, app activation, boot). Compares the linked file on
/// disk with the session's flushed baseline. A clean session is reloaded from disk silently; a
/// dirty session is left untouched and reported so the page can ask the user what to do.
pub async fn doc_check(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let mut state = sess.lock.lock().await;
    let Some(path) = state.path.clone() else {
        let dirty = state.rope != state.baseline_rope;
        return ok(json!({ "changed": false, "dirty": dirty }));
    };
    let meta = tokio::fs::metadata(&path).await.map_err(io_err)?;
    if !meta.is_file() {
        return Err(ApiError::new(400, "That path is not a file"));
    }
    let mtime = mtime_tag(&meta);
    let size = meta.len();
    if !state.base_mtime.is_empty() && mtime == state.base_mtime && size == state.base_bytes {
        let dirty = state.rope != state.baseline_rope;
        return ok(json!({ "changed": false, "dirty": dirty, "mtime": mtime }));
    }
    let disk = read_disk_file(&path).await?;
    if disk.rope == state.baseline_rope {
        // Metadata moved (e.g. a touch) but the content is still the baseline.
        state.base_mtime = disk.mtime.clone();
        state.base_bytes = disk.bytes;
        state.base_hash = disk.hash.clone();
        if state.rope == state.baseline_rope {
            state.crlf = disk.crlf;
        }
        let dirty = state.rope != state.baseline_rope;
        return ok(json!({ "changed": false, "dirty": dirty, "mtime": disk.mtime }));
    }
    let dirty = state.rope != state.baseline_rope;
    if !dirty {
        apply_disk_reload_state(&mut state, &disk);
        let _ = tokio::fs::remove_file(&state.journal).await;
        return ok(disk_reload_json(&st, &path, &disk, true));
    }
    if state.rope == disk.rope {
        // The external write produced exactly the draft: adopt it as the new baseline, clean.
        state.baseline_rope = disk.rope.clone();
        state.crlf = disk.crlf;
        state.base_mtime = disk.mtime.clone();
        state.base_bytes = disk.bytes;
        state.base_hash = disk.hash.clone();
        let _ = tokio::fs::remove_file(&state.journal).await;
        return ok(json!({
            "changed": true,
            "dirty": false,
            "reloaded": false,
            "clean": true,
            "mtime": disk.mtime,
        }));
    }
    ok(json!({
        "changed": true,
        "dirty": true,
        "reloaded": false,
        "mtime": disk.mtime,
    }))
}

/// User chose "Discard changes and reload": replace the mirror and baseline with the disk file
/// and drop the journal, keeping the tab linked to the same path.
pub async fn doc_reload(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let mut state = sess.lock.lock().await;
    let path = state
        .path
        .clone()
        .ok_or_else(|| ApiError::new(409, "This document is not linked to a file"))?;
    let disk = read_disk_file(&path).await?;
    apply_disk_reload_state(&mut state, &disk);
    let _ = tokio::fs::remove_file(&state.journal).await;
    ok(disk_reload_json(&st, &path, &disk, true))
}

/// User chose "Continue with overwrite": keep the unsaved draft and mark it dirty, but move the
/// session's flushed baseline to the disk file so the next Save overwrites it without asking
/// again. The journal is rewritten with the new baseline + a snapshot of the draft.
pub async fn doc_accept_disk(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let mut state = sess.lock.lock().await;
    let path = state
        .path
        .clone()
        .ok_or_else(|| ApiError::new(409, "This document is not linked to a file"))?;
    let disk = read_disk_file(&path).await?;
    state.baseline_rope = disk.rope.clone();
    state.base_mtime = disk.mtime.clone();
    state.base_bytes = disk.bytes;
    state.base_hash = disk.hash.clone();
    let (rev, rope, baseline, crlf, journal, base_mtime, base_bytes, base_hash) = (
        state.rev,
        state.rope.clone(),
        state.baseline_rope.clone(),
        state.crlf,
        state.journal.clone(),
        state.base_mtime.clone(),
        state.base_bytes,
        state.base_hash.clone(),
    );
    let client2 = sess.client.clone();
    let path2 = path.clone();
    tokio::task::spawn_blocking(move || {
        docsession::journal_snapshot(
            &journal,
            &client2,
            Some(path2.as_path()),
            rev,
            &rope,
            &baseline,
            crlf,
            &base_mtime,
            base_bytes,
            &base_hash,
        )
    })
    .await
    .map_err(|_| ApiError::new(500, "Snapshot failed"))?
    .map_err(io_err)?;
    let dirty = state.rope != state.baseline_rope;
    ok(json!({
        "ok": true,
        "dirty": dirty,
        "mtime": disk.mtime,
        "bytes": disk.bytes,
        "readonly": disk.readonly,
        "reason": disk.reason,
    }))
}

/// True when this tab's mirror is an untouched new document: no file linked and nothing but
/// whitespace in the rope. The page keeps the "unsaved changes" flag; this is the content test.
/// `chars().all(..)` short-circuits at the first non-whitespace character, so a normal document
/// answers after one character.
pub async fn doc_blank(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let state = sess.lock.lock().await;
    let linked = state.path.is_some();
    let rope = state.rope.clone();
    drop(state);
    if linked {
        return ok(json!({ "blank": false }));
    }
    let blank = tokio::task::spawn_blocking(move || rope.chars().all(crate::highlight::js_space))
        .await
        .map_err(|_| ApiError::new(500, "Blank check failed"))?;
    ok(json!({ "blank": blank }))
}

#[derive(Deserialize, Default)]
struct DocRenderReq {
    client: Option<String>,
    /// Per-page-load render id (like /api/render's `client`): the stale map must key on
    /// something that restarts with the page, or every render after a tab resume is stale.
    rc: Option<String>,
    seq: Option<u64>,
    /// UTF-16 caret position the preview should center on (large documents render a window).
    around: Option<usize>,
}

/// Preview rendering from the mirror: same block hashes and .codeblock markup as /api/render,
/// but no document text crosses the wire. Large documents render a window around the caret,
/// cut at blank-line boundaries, with moreTop/moreBottom saying where content was cut.
pub async fn doc_render(State(st): St, req: Request) -> Res {
    let DocRenderReq { client, rc, seq, around } = body(req).await?;
    let client = client.unwrap_or_default();
    if !valid_client(&client) {
        return Err(ApiError::new(400, "Invalid client id"));
    }
    if let Some(seq) = seq {
        let map_key = rc.filter(|c| !c.is_empty()).unwrap_or_else(|| client.clone());
        let mut seqs = st.render_seq.lock().unwrap_or_else(|e| e.into_inner());
        if seqs.len() >= 64 && !seqs.contains_key(&map_key) {
            seqs.clear();   // bounded memory: a page that keeps creating ids cannot grow this forever
        }
        let last = seqs.get(&map_key).copied().unwrap_or(0);
        if seq <= last {
            return ok(json!({ "stale": true }));
        }
        seqs.insert(map_key, seq);
    }
    let sess = session_of(&st, &client)?;
    let rope = sess.lock.lock().await.rope.clone();
    let around = around.unwrap_or(0);
    let rendered = tokio::task::spawn_blocking(move || {
        let (start, end, more_top, more_bottom) = docsession::render_window(&rope, around);
        let lo = rope.char_to_byte(start);
        let hi = rope.char_to_byte(end);
        let text = rope.get_byte_slice(lo..hi).map(|s| s.to_string()).unwrap_or_default();
        let blocks = render_blocks(&text);
        (blocks, start > 0 || end < rope.len_chars(), more_top, more_bottom)
    })
    .await
    .map_err(|_| ApiError::new(500, "Preview rendering failed"))?;
    let blocks: Vec<Value> = rendered
        .0
        .into_iter()
        .map(|(h, html)| json!({ "h": h, "html": html }))
        .collect();
    ok(json!({
        "blocks": blocks,
        "windowed": rendered.1,
        "moreTop": rendered.2,
        "moreBottom": rendered.3,
    }))
}

/// The mirror-vs-flushed-baseline diff in CM6 Change format, for createCompareView({ changes }).
/// Computed on a blocking thread; the page never ships either string to the worker.
pub async fn doc_diff(State(st): St, req: Request) -> Res {
    let DocClientReq { client } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let state = sess.lock.lock().await;
    let (rope, baseline) = (state.rope.clone(), state.baseline_rope.clone());
    drop(state);
    let changes = tokio::task::spawn_blocking(move || docsession::diff_ropes(&baseline, &rope))
        .await
        .map_err(|_| ApiError::new(500, "Diff failed"))?;
    let changes: Vec<[usize; 4]> = changes
        .into_iter()
        .map(|c| [c.from_a, c.to_a, c.from_b, c.to_b])
        .collect();
    ok(json!({ "changes": changes }))
}

#[derive(Deserialize, Default)]
struct DocSaveAsReq {
    client: Option<String>,
    path: Option<String>,
    overwrite: Option<bool>,
}

#[derive(Deserialize)]
struct DocFlushReq {
    client: String,
    path: Option<String>,
    force: Option<bool>,
}

/// Serializes the mirror (CRLF re-applied per the session's flag, exactly withEol) and runs the
/// existing save chain on those bytes. The page never builds the content string. On success the
/// journal is rotated to a flush marker and the session's flushed baseline becomes the mirror.
pub async fn doc_flush(State(st): St, req: Request) -> Res {
    let DocFlushReq { client, path: req_path, force } = body(req).await?;
    let sess = session_of(&st, &client)?;

    // hold the session lock for the whole flush so no delta can land mid-save
    let mut state = sess.lock.lock().await;
    let path = state.path.clone().ok_or_else(|| {
        ApiError::new(409, "This document is not linked to a file; Save as… picks a path")
    })?;
    if let Some(req_path) = req_path {
        let abs = to_abs(&st, Some(req_path))?;
        if abs != path {
            let mut e = ApiError::new(409, "Wrong file");
            e.extra.insert("pathMismatch".into(), Value::Bool(true));
            return Err(e);
        }
    }
    if !force.unwrap_or(false) && !state.base_mtime.is_empty() {
        if let Ok(meta) = tokio::fs::metadata(&path).await {
            if mtime_tag(&meta) != state.base_mtime || meta.len() != state.base_bytes {
                let mut e = ApiError::new(409, "File changed on disk");
                e.extra.insert("changed".into(), Value::Bool(true));
                return Err(e);
            }
        }
    }
    let (rope, crlf, rev, journal) = (state.rope.clone(), state.crlf, state.rev, state.journal.clone());
    let rope_at_rev = rope.clone();
    let rope_for_hash = rope_at_rev.clone();
    let (bytes, base_hash) = tokio::task::spawn_blocking(move || {
        (docsession::rope_to_bytes(&rope, crlf), docsession::rope_hash(&rope_for_hash))
    })
    .await
    .map_err(|_| ApiError::new(500, "Flush failed"))?;
    let (path_shown, bytes_written, mtime) = save_bytes(&st, path.clone(), bytes, false, false).await?;

    // rotate the journal to a flush marker and bring the session's flushed baseline in step
    let client2 = sess.client.clone();
    let mtime_for_journal = mtime.clone();
    let hash_for_journal = base_hash.clone();
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        docsession::journal_flush_marker(&journal, &client2, Some(path.as_path()), rev, &mtime_for_journal, bytes_written, &hash_for_journal, crlf)
    })
    .await
    .map_err(|_| ApiError::new(500, "Flush failed"))?
    .map_err(io_err)?;
    // the baseline is the rope that was written
    state.baseline_rope = rope_at_rev;
    state.base_mtime = mtime.clone();
    state.base_bytes = bytes_written;
    state.base_hash = base_hash;
    ok(json!({ "ok": true, "path": path_shown, "bytes": bytes_written, "mtime": mtime }))
}

/// Save As through the session: writes the mirror to the chosen path (same chain, same outside
/// error shape), then re-keys the session to it — path, journal and flushed baseline.
pub async fn doc_saveas(State(st): St, req: Request) -> Res {
    let DocSaveAsReq { client, path, overwrite } = body(req).await?;
    let client = client.unwrap_or_default();
    let sess = session_of(&st, &client)?;
    let mut state = sess.lock.lock().await;
    let abs = to_abs(&st, path)?;

    let (rope, crlf, rev) = (state.rope.clone(), state.crlf, state.rev);
    let rope_at_rev = rope.clone();
    let rope_for_hash = rope_at_rev.clone();
    let (bytes, base_hash) = tokio::task::spawn_blocking(move || {
        (docsession::rope_to_bytes(&rope, crlf), docsession::rope_hash(&rope_for_hash))
    })
    .await
    .map_err(|_| ApiError::new(500, "Save failed"))?;
    let (path_shown, bytes_written, mtime) = save_bytes(&st, abs.clone(), bytes, true, overwrite.unwrap_or(false)).await?;

    // re-key: the journal moves to the new path; the old one is spent
    let client2 = sess.client.clone();
    let old_journal = state.journal.clone();
    let new_journal = docsession::journal_path(&client2, Some(&abs));
    let abs_for_state = abs.clone();
    let mtime_for_journal = mtime.clone();
    let hash_for_journal = base_hash.clone();
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        docsession::journal_flush_marker(&new_journal, &client2, Some(abs.as_path()), rev, &mtime_for_journal, bytes_written, &hash_for_journal, crlf)?;
        let _ = std::fs::remove_file(&old_journal);
        Ok(())
    })
    .await
    .map_err(|_| ApiError::new(500, "Save failed"))?
    .map_err(io_err)?;
    state.path = Some(abs_for_state);
    state.journal = docsession::journal_path(&client, state.path.as_deref());
    state.baseline_rope = rope_at_rev;
    state.base_mtime = mtime.clone();
    state.base_bytes = bytes_written;
    state.base_hash = base_hash;
    ok(json!({ "ok": true, "path": path_shown, "bytes": bytes_written, "mtime": mtime }))
}

/// Anything under /api/ that is not a known route.
pub fn not_found(req: &Request<Body>) -> Response {
    match guard(req.method(), req.headers()) {
        Ok(()) => ApiError::new(404, "Not found").into_response(),
        Err(e) => e.into_response(),
    }
}
