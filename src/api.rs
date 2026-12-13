use crate::paths::{self, file_name, has_allowed_ext, in_root, rel};
use crate::resolve::{self, lf, MAX_FILE};
use crate::AppState;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, CONTROLS};
use pulldown_cmark::{html, CodeBlockKind, Event, Options, Parser, Tag};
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

fn mtime_tag(meta: &std::fs::Metadata) -> String {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| format!("{}.{:09}", d.as_secs(), d.subsec_nanos()))
        .unwrap_or_default()
}

/// Longest line in bytes (newline-delimited). Used to switch off wrapping and language parsing for
/// minified/single-line files before they are loaded into CodeMirror.
fn max_line_len(bytes: &[u8]) -> usize {
    bytes.split(|b| *b == b'\n').map(|line| line.len()).max().unwrap_or(0)
}

/// `Some(reason)` when these bytes are not text the editor may write back: UTF-16 (a BOM), a NUL
/// byte, or malformed UTF-8. Saving re-checks the file on disk with the same test.
fn text_problem(bytes: &[u8]) -> Option<&'static str> {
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

/// Previous contents of overwritten files: `~/.sturdy-editor-backups/<name>-<hash8>.bak`, newest ~50.
fn backups_dir() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-backups")
}

fn write_backup(abs: &std::path::Path, bytes: &[u8]) {
    let dir = backups_dir();
    let _ = std::fs::create_dir_all(&dir);
    let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tag = fnv1a_hex(&abs.to_string_lossy());
    let path = dir.join(format!("{name}-{}.bak", &tag[..8]));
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

/// Allow one file outside the root, and remember it across restarts.
fn approve(st: &AppState, abs: PathBuf) {
    let mut ap = st.approved.lock().unwrap();
    if ap.insert(abs) {
        let list: Vec<String> = ap.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        let _ = std::fs::write(allowed_file(), serde_json::to_string(&list).unwrap_or_default());
    }
}

/* ---------- path policy ---------- */
fn to_abs(st: &AppState, p: Option<String>) -> Result<PathBuf, ApiError> {
    let p = p.filter(|s| !s.trim().is_empty() && !s.contains('\0')).ok_or_else(|| ApiError::new(400, "Invalid path"))?;
    let abs = paths::resolve(&st.root, &p);
    let approved = st.approved.lock().unwrap().contains(&abs);
    let in_extra = st.extra_roots.iter().any(|r| in_root(r, &abs));
    if !in_root(&st.root, &abs) && !in_extra && !approved {
        let mut e = ApiError::new(
            403,
            format!("That file is outside {} and has not been allowed yet", st.root.display()),
        );
        e.extra.insert("outside".into(), Value::Bool(true));
        return Err(e);
    }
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
    ok(json!({ "app": "md-editor", "api": API_VERSION }))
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
fn fnv1a_hex(s: &str) -> String {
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
        html::push_html(&mut s, cur.drain(..));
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
    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_FOOTNOTES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    let parser = Parser::new_ext(text, options).filter(|event| {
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
}

/// File-type icon for a tab: `{ glyph, color }`. `glyph` is a Nerd Font code point (the app bundles
/// "Symbols Nerd Font Mono" to draw it); `color` is `#rrggbb`, picked for a dark or light tab bar.
/// Pure lookup: it never touches the disk, so the file name does not even have to exist.
pub async fn file_icon(State(_st): St, req: Request) -> Res {
    let IconReq { name, dark } = body(req).await?;
    let name = name.unwrap_or_default();
    // keep only the last path component, so "dir/Cargo.toml" and "Cargo.toml" give the same icon
    let base = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let base = if base.is_empty() { "untitled.md" } else { base };
    let theme = if dark.unwrap_or(true) { devicons::Theme::Dark } else { devicons::Theme::Light };
    let icon = devicons::icon_for_file(base, &Some(theme));
    ok(json!({ "glyph": icon.icon.to_string(), "color": icon.color }))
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
    if !has_allowed_ext(&abs) {
        return Err(ApiError::new(400, "That file type is not supported"));
    }
    match tokio::fs::metadata(&abs).await {
        Ok(m) if m.is_file() => {}
        Ok(_) => return Err(ApiError::new(400, "That path is not a file")),
        Err(e) => return Err(io_err(e)),
    }
    approve(&st, abs.clone());
    *st.last_open.lock().unwrap() = Some(abs.clone());
    let _ = std::fs::write(last_file(), json!({ "path": abs.to_string_lossy() }).to_string());
    ok(json!({ "ok": true, "path": abs.to_string_lossy() }))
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
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorPos {
    pub pos: usize,
    #[serde(default)]
    pub anchor: Option<usize>,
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
    let _ = std::fs::write(cursors_file(), serde_json::to_string(map).unwrap_or_default());
}

#[derive(Deserialize, Default)]
struct CursorReq {
    path: Option<String>,
    pos: Option<usize>,
    anchor: Option<usize>,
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
        Some(c) => ok(json!({ "pos": c.pos, "anchor": c.anchor })),
        None => ok(json!({})),
    }
}

/// Stores the caret offset and selection anchor for one linked file. Writes the small cache file only
/// when the position really changed, so typing does not rewrite it on every debounce tick.
pub async fn set_cursor(State(st): St, req: Request) -> Res {
    let CursorReq { path, pos, anchor } = body(req).await?;
    let key = cursor_key(&st, path)?;
    let pos = pos.ok_or_else(|| ApiError::new(400, "Missing cursor position"))?;
    let entry = CursorPos { pos, anchor };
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

pub async fn ls(State(st): St, req: Request) -> Res {
    let LsReq { dir } = body(req).await?;
    let dir = dir.filter(|d| !d.is_empty()).unwrap_or_else(|| ".".into());
    let abs = paths::normalize(&st.root.join(&dir));
    if abs != st.root && !in_root(&st.root, &abs) {
        return Err(ApiError::new(403, "Outside the root folder"));
    }
    let mut entries: Vec<(bool, String)> = vec![]; // (is_dir, name)
    let mut rd = tokio::fs::read_dir(&abs).await.map_err(io_err)?;
    while let Some(ent) = rd.next_entry().await.map_err(io_err)? {
        let name = ent.file_name().to_string_lossy().into_owned();
        let Ok(ft) = ent.file_type().await else { continue };
        if name.starts_with('.') || ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            entries.push((true, name));
        } else if ft.is_file() && has_allowed_ext(std::path::Path::new(&name)) {
            entries.push((false, name));
        }
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let at_root = abs == st.root;
    let parent = if at_root { Value::Null } else { Value::String(rel(&st.root, abs.parent().unwrap_or(&st.root))) };
    ok(json!({
        "dir": if at_root { String::new() } else { rel(&st.root, &abs) },
        "parent": parent,
        "root": st.root.to_string_lossy(),
        "entries": entries.iter().map(|(d, n)| json!({ "name": n, "type": if *d { "dir" } else { "file" } })).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize, Default)]
struct SaveReq {
    path: Option<String>,
    content: Option<String>,
    overwrite: Option<bool>,
}

async fn save_impl(st: Arc<AppState>, req: Request, save_as: bool) -> Res {
    let SaveReq { path, content, overwrite } = body(req).await?;
    let content = content.ok_or_else(|| ApiError::new(400, "Missing content"))?;
    let abs = to_abs(&st, path)?;
    let meta = tokio::fs::metadata(&abs).await.ok();
    let exists = meta.is_some();
    if !save_as && !exists {
        return Err(ApiError::new(404, "The linked file no longer exists"));
    }
    if save_as && exists && overwrite != Some(true) {
        return Ok(json_response(
            StatusCode::CONFLICT,
            json!({ "error": "File already exists", "exists": true, "path": rel(&st.root, &abs) }),
        ));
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
    out.write_all(content.as_bytes()).await.map_err(io_err)?;
    out.sync_all().await.map_err(io_err)?;
    drop(out);
    // read it back: only report success when the file on disk really holds the text
    let back = tokio::fs::read(&abs).await.map_err(io_err)?;
    if back != content.as_bytes() {
        return Err(ApiError::new(500, "Verification failed: the file on disk does not match what was sent"));
    }
    let written = tokio::fs::metadata(&abs).await.ok();
    ok(json!({
        "ok": true,
        "path": rel(&st.root, &abs),
        "bytes": content.len(),
        "mtime": written.map(|m| mtime_tag(&m)).unwrap_or_default(),
    }))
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

/// Anything under /api/ that is not a known route.
pub fn not_found(req: &Request<Body>) -> Response {
    match guard(req.method(), req.headers()) {
        Ok(()) => ApiError::new(404, "Not found").into_response(),
        Err(e) => e.into_response(),
    }
}
