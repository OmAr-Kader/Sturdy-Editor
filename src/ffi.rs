//! C interface used by the Swift XPC service (see `md_editor.h`).
//!
//! Contract (all pointers are owned by the caller unless stated):
//! - `md_init(config_json, len)` once, before anything else. Safe to call again (returns 0).
//! - `md_request(meta_json, meta_len, body, body_len, out)` runs one request to completion and
//!   fills `out`; the response buffers belong to Rust until `md_response_free(out)`.
//! - A panic anywhere inside is caught and reported as an error code / HTTP 500. It never unwinds
//!   into Swift, so one bad request cannot take the service down.
use std::collections::HashMap;
use std::os::raw::c_int;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::{HeaderName, HeaderValue, Method, Request, StatusCode, Uri};
use axum::Router;
use serde::Deserialize;
use tower::ServiceExt;

struct Core {
    rt: tokio::runtime::Runtime,
    app: Router,
}

static CORE: OnceLock<Core> = OnceLock::new();
/// Several tabs may ask the service to start at the same moment; only one may build the core.
static INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub const MD_OK: c_int = 0;
pub const MD_ERR_NOT_INIT: c_int = 1;
pub const MD_ERR_BAD_INPUT: c_int = 2;
pub const MD_ERR_PANIC: c_int = 3;
pub const MD_ERR_INIT: c_int = 4;

#[repr(C)]
pub struct MdBuf {
    pub ptr: *mut u8,
    pub len: usize,
}

#[repr(C)]
pub struct MdResponse {
    pub status: u16,
    /// JSON object `{ "Header-Name": "value", ... }`
    pub headers: MdBuf,
    pub body: MdBuf,
}

impl MdBuf {
    const EMPTY: MdBuf = MdBuf { ptr: std::ptr::null_mut(), len: 0 };

    fn from_vec(v: Vec<u8>) -> MdBuf {
        if v.is_empty() {
            return MdBuf::EMPTY;
        }
        let b = v.into_boxed_slice();
        let len = b.len();
        MdBuf { ptr: Box::into_raw(b) as *mut u8, len }
    }

    /// # Safety: `self` must come from `from_vec` and not have been freed.
    unsafe fn free(self) {
        if !self.ptr.is_null() && self.len > 0 {
            drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(self.ptr, self.len)));
        }
    }
}

#[derive(Deserialize)]
struct Config {
    root: String,
    #[serde(default)]
    extra_roots: Vec<String>,
    home: Option<String>,
    #[serde(default)]
    native_token: String,
    #[serde(default)]
    excluded_names: Vec<String>,
}

#[derive(Deserialize)]
struct Meta {
    method: String,
    target: String,
    #[serde(default)]
    headers: HashMap<String, String>,
}

fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        // SAFETY: the caller promises `ptr` points to `len` readable bytes for this call.
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

fn init_inner(config: &[u8]) -> c_int {
    let _guard = INIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if CORE.get().is_some() {
        return MD_OK;
    }
    let Ok(cfg) = serde_json::from_slice::<Config>(config) else { return MD_ERR_BAD_INPUT };
    if let Some(home) = cfg.home.filter(|h| !h.is_empty()) {
        crate::paths::set_home(PathBuf::from(home));
    }
    let norm = |p: &str| {
        let p = crate::paths::expand(p);
        std::path::absolute(&p).map(|a| crate::paths::normalize(&a)).unwrap_or(p)
    };
    let root = norm(&cfg.root);
    if !root.is_dir() {
        eprintln!("sturdy-editor: root folder not found: {}", root.display());
        return MD_ERR_BAD_INPUT;
    }
    let extra: Vec<PathBuf> = cfg.extra_roots.iter().map(|p| norm(p)).filter(|p| p.is_dir()).collect();
    // Small on purpose: a local, single-user helper. The default (one worker per core + up to 512
    // blocking threads) only costs memory. Blocking threads exit after 2 s idle.
    let Ok(rt) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .thread_keep_alive(Duration::from_secs(2))
        .enable_all()
        .build()
    else {
        return MD_ERR_INIT;
    };
    let app = crate::router(crate::make_state(root, extra, cfg.native_token, cfg.excluded_names));
    let _ = CORE.set(Core { rt, app });
    MD_OK
}

/// Starts the core. `config` is JSON: `{ "root", "extra_roots": [], "home", "native_token" }`.
/// Returns 0 on success.
#[no_mangle]
pub extern "C" fn md_init(config: *const u8, len: usize) -> c_int {
    let cfg = slice(config, len);
    catch_unwind(AssertUnwindSafe(|| init_inner(cfg))).unwrap_or(MD_ERR_PANIC)
}

fn text_response(status: StatusCode, msg: &str) -> (u16, Vec<u8>, Vec<u8>) {
    let headers = br#"{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}"#.to_vec();
    (status.as_u16(), headers, msg.as_bytes().to_vec())
}

fn request_inner(meta: &[u8], body: &[u8]) -> Result<(u16, Vec<u8>, Vec<u8>), c_int> {
    let core = CORE.get().ok_or(MD_ERR_NOT_INIT)?;
    let meta: Meta = serde_json::from_slice(meta).map_err(|_| MD_ERR_BAD_INPUT)?;
    let method = Method::from_bytes(meta.method.as_bytes()).map_err(|_| MD_ERR_BAD_INPUT)?;
    let uri: Uri = match meta.target.parse() {
        Ok(u) => u,
        Err(_) => return Ok(text_response(StatusCode::BAD_REQUEST, "Bad request target")),
    };
    let mut builder = Request::builder().method(method).uri(uri);
    for (k, v) in &meta.headers {
        let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) else {
            return Ok(text_response(StatusCode::BAD_REQUEST, "Bad header"));
        };
        builder = builder.header(name, value);
    }
    let Ok(req) = builder.body(Body::from(Bytes::copy_from_slice(body))) else {
        return Ok(text_response(StatusCode::BAD_REQUEST, "Bad request"));
    };

    let app = core.app.clone();
    let (parts, bytes) = core.rt.block_on(async move {
        let Ok(resp) = app.oneshot(req).await;
        let (parts, body) = resp.into_parts();
        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap_or_default();
        (parts, bytes)
    });

    let mut headers = serde_json::Map::new();
    for (k, v) in &parts.headers {
        if let Ok(v) = v.to_str() {
            let key = k.as_str().to_string();
            match headers.get_mut(&key) {
                Some(serde_json::Value::String(old)) => {
                    old.push_str(", ");
                    old.push_str(v);
                }
                _ => {
                    headers.insert(key, serde_json::Value::String(v.to_string()));
                }
            }
        }
    }
    let headers = serde_json::to_vec(&headers).unwrap_or_else(|_| b"{}".to_vec());
    Ok((parts.status.as_u16(), headers, bytes.to_vec()))
}

/// Runs one request. `meta` is JSON `{ "method", "target", "headers": { ... } }`.
/// Returns 0 and fills `out`, or an error code (then `out` is zeroed).
#[no_mangle]
pub extern "C" fn md_request(meta: *const u8, meta_len: usize, body: *const u8, body_len: usize, out: *mut MdResponse) -> c_int {
    if out.is_null() {
        return MD_ERR_BAD_INPUT;
    }
    // SAFETY: `out` is non-null and the caller provides writable storage for one MdResponse.
    unsafe { out.write(MdResponse { status: 0, headers: MdBuf::EMPTY, body: MdBuf::EMPTY }) };
    let (meta, body) = (slice(meta, meta_len), slice(body, body_len));
    let result = catch_unwind(AssertUnwindSafe(|| request_inner(meta, body)));
    match result {
        Ok(Ok((status, headers, body))) => {
            unsafe { out.write(MdResponse { status, headers: MdBuf::from_vec(headers), body: MdBuf::from_vec(body) }) };
            MD_OK
        }
        Ok(Err(code)) => code,
        Err(_) => MD_ERR_PANIC,
    }
}

/// Releases the buffers of a response filled by `md_request`. Safe to call on a zeroed response.
#[no_mangle]
pub extern "C" fn md_response_free(out: *mut MdResponse) {
    if out.is_null() {
        return;
    }
    // SAFETY: `out` was filled by md_request and is freed exactly once by the caller.
    unsafe {
        let r = out.read();
        r.headers.free();
        r.body.free();
        out.write(MdResponse { status: 0, headers: MdBuf::EMPTY, body: MdBuf::EMPTY });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // The core is process-wide (like the XPC service), so the tests share one init and run serially.
    static LOCK: Mutex<()> = Mutex::new(());

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("md-editor-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn init() {
        let d = dir();
        let cfg = serde_json::json!({ "root": d, "home": d, "native_token": "secret" }).to_string();
        assert_eq!(md_init(cfg.as_ptr(), cfg.len()), MD_OK);
        assert_eq!(md_init(cfg.as_ptr(), cfg.len()), MD_OK); // idempotent
    }

    fn call(method: &str, target: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, String) {
        let h: HashMap<&str, &str> = headers.iter().cloned().collect();
        let meta = serde_json::json!({ "method": method, "target": target, "headers": h }).to_string();
        let mut out = MdResponse { status: 0, headers: MdBuf::EMPTY, body: MdBuf::EMPTY };
        let rc = md_request(meta.as_ptr(), meta.len(), body.as_ptr(), body.len(), &mut out);
        assert_eq!(rc, MD_OK);
        let r = (
            out.status,
            String::from_utf8_lossy(slice(out.headers.ptr, out.headers.len)).into_owned(),
            String::from_utf8_lossy(slice(out.body.ptr, out.body.len)).into_owned(),
        );
        md_response_free(&mut out);
        r
    }

    const JSON: [(&str, &str); 4] = [("Host", "app"), ("X-MD-Editor", "1"), ("Content-Type", "application/json"), ("Origin", "mdeditor://app")];

    #[test]
    fn hello_page_and_guards() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let (s, _, b) = call("GET", "/api/hello", &[("Host", "app")], "");
        assert_eq!(s, 200);
        assert!(b.contains("\"api\":5"), "{b}");
        // wrong host is refused
        assert_eq!(call("GET", "/api/hello", &[("Host", "localhost:5173")], "").0, 403);
        // the page itself is served
        let (s, h, b) = call("GET", "/", &[("Host", "app")], "");
        assert_eq!(s, 200);
        assert!(h.to_lowercase().contains("text/html"), "{h}");
        assert!(b.contains("<html") || b.contains("<!DOCTYPE") || b.contains("<!doctype"));
        // POST without the custom header is refused
        assert_eq!(call("POST", "/api/stats", &[("Host", "app"), ("Content-Type", "application/json")], "{}").0, 403);
        // foreign origin is refused
        assert_eq!(call("POST", "/api/stats", &[("Host", "app"), ("X-MD-Editor", "1"), ("Content-Type", "application/json"), ("Origin", "https://evil.example")], "{}").0, 403);
    }

    #[test]
    fn colouring_routes_work_through_the_router() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // a route needs the same guard headers as every other one
        assert_eq!(call("POST", "/api/hl/blocks", &[("Host", "app"), ("Content-Type", "application/json")], "{}").0, 403);
        let blocks = serde_json::json!({ "items": [{ "mode": "code", "lang": "json", "text": "{\"a\": 1}" }, { "mode": "code", "lang": "nope", "text": "x" }] }).to_string();
        let (s, _, b) = call("POST", "/api/hl/blocks", &JSON, &blocks);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"ok\":true") && b.contains("\"ok\":false"), "{b}");
        // the session routes are gone: the editor colours itself with CodeMirror 6 now
        assert_eq!(call("POST", "/api/hl/sync", &JSON, "{}").0, 404);
        assert_eq!(call("POST", "/api/hl/close", &JSON, "{}").0, 404);
        assert_eq!(call("POST", "/api/diff", &JSON, "{}").0, 404);
    }

    #[test]
    fn save_read_roundtrip_and_dialog_token() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("note.md");
        std::fs::write(&f, "# hi\n").unwrap();
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/read", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("# hi"));
        let body = serde_json::json!({ "path": f, "content": "# changed\n" }).to_string();
        let (s, _, b) = call("POST", "/api/save", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "# changed\n");

        // the page cannot approve a path itself: no token / wrong token -> 403
        let outside = serde_json::json!({ "chosen": "/etc/hosts" }).to_string();
        assert_eq!(call("POST", "/api/pick", &JSON, &outside).0, 403);
        let mut bad = JSON.to_vec();
        bad.push(("X-MD-Native", "wrong"));
        assert_eq!(call("POST", "/api/pick", &bad, &outside).0, 403);
        // with the app's token, cancel and a real choice both work
        let mut good = JSON.to_vec();
        good.push(("X-MD-Native", "secret"));
        let (s, _, b) = call("POST", "/api/pick", &good, "{}");
        assert_eq!((s, b.contains("cancelled")), (200, true));
        let chosen = serde_json::json!({ "chosen": f }).to_string();
        let (s, _, b) = call("POST", "/api/pick", &good, &chosen);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("# changed"));
    }

    #[test]
    fn path_exists_route() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("exists-check.md");
        std::fs::write(&f, "x").unwrap();
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/pathexists", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"exists\":true"), "{b}");
        let missing = dir().join("exists-check-missing.md");
        let body = serde_json::json!({ "path": missing }).to_string();
        let (s, _, b) = call("POST", "/api/pathexists", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"exists\":false"), "{b}");
        // same guard as every other route
        assert_eq!(call("POST", "/api/pathexists", &[("Host", "app"), ("Content-Type", "application/json")], "{}").0, 403);
    }

    #[test]
    fn name_check_matches_the_page_rules() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("name-check-source.md");
        std::fs::write(&f, "x").unwrap();
        let existing = dir().join("name-check-existing.md");
        std::fs::write(&existing, "x").unwrap();

        let check = |base: &str, ext: &str| -> serde_json::Value {
            let body = serde_json::json!({ "path": f, "base": base, "ext": ext }).to_string();
            let (s, _, out) = call("POST", "/api/namecheck", &JSON, &body);
            assert_eq!(s, 200, "{out}");
            serde_json::from_str(&out).unwrap()
        };

        let illegal = "A file name cannot contain / \\ : * ? \" < > |";
        let cases: [(&str, &str); 15] = [
            ("", "Enter a file name"),
            (".", "That name is not allowed"),
            ("..", "That name is not allowed"),
            ("a:b", illegal),
            ("a/b", illegal),
            ("a\\b", illegal),
            ("a?b", illegal),
            ("a*b", illegal),
            ("a\"b", illegal),
            ("a<b", illegal),
            ("a>b", illegal),
            ("a|b", illegal),
            ("a\u{1}b", illegal),
            ("a.", "A file name cannot end with a dot or space"),
            ("a ", "A file name cannot end with a dot or space"),
        ];
        for (base, problem) in cases {
            let v = check(base, "md");
            assert_eq!(v["ok"], false, "{base:?}: {v}");
            assert_eq!(v["problem"], problem, "{base:?}: {v}");
        }

        let long = "a".repeat(201);
        let v = check(&long, "md");
        assert_eq!(v["ok"], false, "{v}");
        assert_eq!(v["problem"], "That name is too long");

        // A valid name: `name` is base + "." + ext and `path` is the target in the source folder.
        let v = check("fresh", "md");
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["problem"], "");
        assert_eq!(v["name"], "fresh.md");
        let want = dir().join("fresh.md");
        assert_eq!(v["path"], want.to_string_lossy().as_ref());
        assert_eq!(v["exists"], false);

        // An existing file is reported without touching the disk.
        let v = check("name-check-existing", "md");
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["exists"], true, "{v}");

        // Tree rename: empty ext means base is already the full name.
        let body = serde_json::json!({ "path": f, "base": "folder", "ext": "" }).to_string();
        let (s, _, out) = call("POST", "/api/namecheck", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["name"], "folder");
        // A full name (no appended extension) uses the full-name limit, not the 200-char base cap.
        let long_full = "a".repeat(201);
        let v = check(&long_full, "");
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["name"], long_full);

        // /api/rename now refuses a name Windows cannot create, with the same message.
        let body = serde_json::json!({ "path": f, "newName": "a:b.md" }).to_string();
        let (s, _, out) = call("POST", "/api/rename", &JSON, &body);
        assert_eq!(s, 400, "{out}");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["error"], illegal);
    }

    #[test]
    fn file_icons_batch_matches_single() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // The batch route must return exactly what the single route returns, in order.
        // Cover: a code file, a Markdown file, a directory, a path with a folder prefix,
        // an empty name, and both themes.
        let cases: [(&str, bool); 6] = [
            ("main.rs", false),
            ("README.md", false),
            ("src", true),
            ("src/Cargo.toml", false),
            ("", false),
            ("docs/", false),
        ];
        for dark in [true, false] {
            let items: Vec<serde_json::Value> =
                cases.iter().map(|(name, dir)| serde_json::json!({ "name": name, "dir": dir })).collect();
            let body = serde_json::json!({ "dark": dark, "items": items }).to_string();
            let (s, _, out) = call("POST", "/api/fileicons", &JSON, &body);
            assert_eq!(s, 200, "{out}");
            let v: serde_json::Value = serde_json::from_str(&out).unwrap();
            let icons = v["icons"].as_array().expect("icons array");
            assert_eq!(icons.len(), cases.len(), "one answer per item");
            for (i, (name, dir)) in cases.iter().enumerate() {
                let one = serde_json::json!({ "name": name, "dark": dark, "dir": dir }).to_string();
                let (s1, _, out1) = call("POST", "/api/fileicon", &JSON, &one);
                assert_eq!(s1, 200, "{out1}");
                let v1: serde_json::Value = serde_json::from_str(&out1).unwrap();
                assert_eq!(icons[i]["glyph"], v1["glyph"], "glyph for {name:?} dark={dark}");
                assert_eq!(icons[i]["color"], v1["color"], "color for {name:?} dark={dark}");
            }
        }
        // Positional even when an item omits its fields, and the default theme is dark.
        let body = serde_json::json!({ "items": [{}, { "name": "x.rs" }] }).to_string();
        let (s, _, out) = call("POST", "/api/fileicons", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["icons"].as_array().unwrap().len(), 2);
        // The cap is enforced so one huge level cannot make an unbounded answer.
        let many = serde_json::json!({ "items": vec![serde_json::json!({ "name": "a.md" }); 4097] }).to_string();
        assert_eq!(call("POST", "/api/fileicons", &JSON, &many).0, 413);
        // Same guard as every other route.
        assert_eq!(call("POST", "/api/fileicons", &[("Host", "app"), ("Content-Type", "application/json")], "{}").0, 403);
    }

    #[test]
    fn project_tree_rename_and_clone_draft() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let proj = dir().join("project-tree-test");
        let sub = proj.join("sub");
        let hidden = proj.join(".hidden");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        let a = proj.join("a.md");
        let b = sub.join("b.md");
        std::fs::write(&a, "# a\n").unwrap();
        std::fs::write(&b, "# b\n").unwrap();
        std::fs::write(proj.join(".env"), "SECRET=1\n").unwrap();
        std::fs::write(hidden.join(".secret.md"), "# secret\n").unwrap();

        // /api/ls lists folders (including dot-prefixed ones) and supported files with absolute paths.
        let body = serde_json::json!({ "dir": proj }).to_string();
        let (s, _, out) = call("POST", "/api/ls", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        assert!(out.contains("\"name\":\"sub\"") && out.contains("\"name\":\"a.md\""), "{out}");
        assert!(out.contains("\"name\":\".hidden\""), "{out}");
        assert!(!out.contains("\"name\":\".env\""), "{out}");
        assert!(out.contains(&a.to_string_lossy().to_string()), "{out}");

        // Global Exclude hides matching folder and file names from /api/ls.
        let body = serde_json::json!({ "names": [".hidden", "a.md"] }).to_string();
        let (s, _, out) = call("POST", "/api/exclude", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let body = serde_json::json!({ "dir": proj }).to_string();
        let (s, _, out) = call("POST", "/api/ls", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        assert!(!out.contains("\"name\":\".hidden\"") && !out.contains("\"name\":\"a.md\""), "{out}");
        assert!(out.contains("\"name\":\"sub\""), "{out}");
        let body = serde_json::json!({ "names": [] }).to_string();
        let (s, _, out) = call("POST", "/api/exclude", &JSON, &body);
        assert_eq!(s, 200, "{out}");

        // Real rename of a file: old path disappears, new path exists.
        let body = serde_json::json!({ "path": a, "newName": "renamed.md" }).to_string();
        let (s, _, out) = call("POST", "/api/rename", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let renamed = proj.join("renamed.md");
        assert!(renamed.is_file() && !a.exists(), "{out}");
        // Renaming back works because the old name is gone.
        let body = serde_json::json!({ "path": renamed, "newName": "a.md" }).to_string();
        let (s, _, out) = call("POST", "/api/rename", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        assert!(a.is_file() && !renamed.exists(), "{out}");

        // Rename a folder and its child follows.
        let body = serde_json::json!({ "path": sub, "newName": "sub2" }).to_string();
        let (s, _, out) = call("POST", "/api/rename", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        assert!(proj.join("sub2").join("b.md").is_file() && !sub.exists(), "{out}");

        // Open a session, edit it, then clone the draft into another client.
        let body = serde_json::json!({ "client": "clone-src", "path": a }).to_string();
        let (s, _, out) = call("POST", "/api/doc/open", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let opened: serde_json::Value = serde_json::from_str(&out).unwrap();
        let rev = opened["rev"].as_u64().unwrap();
        let delta = serde_json::json!({
            "client": "clone-src",
            "rev": rev,
            "edits": [{ "from": 0, "to": 0, "insert": "unsaved " }],
            "len": 12,
        }).to_string();
        let (s, _, out) = call("POST", "/api/doc/delta", &JSON, &delta);
        assert_eq!(s, 200, "{out}");
        let body = serde_json::json!({ "client": "clone-dst", "path": a, "cloneFrom": "clone-src" }).to_string();
        let (s, _, out) = call("POST", "/api/doc/open", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let cloned: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(cloned["dirty"].as_bool(), Some(true), "{out}");
        let body = serde_json::json!({ "client": "clone-dst", "offset": 0, "length": 4096 }).to_string();
        let (s, _, out) = call("POST", "/api/doc/text", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        assert!(out.contains("unsaved # a"), "{out}");
    }

    #[test]
    fn cursor_cache_roundtrip() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("cursor.md");
        std::fs::write(&f, "# hi\n").unwrap();
        // no cached position yet
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/getcursor", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(!b.contains("\"pos\""), "{b}");
        // store one, then read it back
        let body = serde_json::json!({
            "path": f, "pos": 7, "anchor": 3,
            "scroll_top": 120.5, "scroll_line": 4, "scroll_offset": 12.25
        }).to_string();
        let (s, _, b) = call("POST", "/api/setcursor", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/getcursor", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"pos\":7") && b.contains("\"anchor\":3"), "{b}");
        assert!(b.contains("\"scroll_top\":120.5") && b.contains("\"scroll_line\":4")
            && b.contains("\"scroll_offset\":12.25"), "{b}");
        // files the editor cannot open are not cached either
        let body = serde_json::json!({ "path": "/etc/hosts", "pos": 1 }).to_string();
        assert_eq!(call("POST", "/api/setcursor", &JSON, &body).0, 400);
    }

    #[test]
    fn render_blocks_are_stable_and_stale_renders_are_skipped() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let md = "# Title\n\n```rust\nfn main() {}\n```\n\nA paragraph.\n";
        let body = serde_json::json!({ "text": md, "client": "tab-render", "seq": 10 }).to_string();
        let (s, _, b) = call("POST", "/api/render", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let first: serde_json::Value = serde_json::from_str(&b).unwrap();
        let html = first["html"].as_str().unwrap();
        // the code block keeps the classes style.css and the copy button rely on
        assert!(html.contains("class=\"codeblock\""), "{html}");
        assert!(html.contains("class=\"codehead\"") && html.contains("class=\"copy\""), "{html}");
        assert!(html.contains("language-"), "{html}");
        assert!(!html.contains("<script"), "{html}");
        let blocks = first["blocks"].as_array().unwrap();
        assert!(blocks.len() >= 3, "{b}");
        let hashes: Vec<&str> = blocks.iter().map(|x| x["h"].as_str().unwrap()).collect();

        // the same document hashes the same for a different tab and seq
        let body = serde_json::json!({ "text": md, "client": "tab-render-other", "seq": 1 }).to_string();
        let (s, _, b) = call("POST", "/api/render", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let second: serde_json::Value = serde_json::from_str(&b).unwrap();
        let again: Vec<&str> = second["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["h"].as_str().unwrap())
            .collect();
        assert_eq!(hashes, again);

        // an older seq for the same tab is skipped, a newer one is rendered
        let body = serde_json::json!({ "text": "# older", "client": "tab-render", "seq": 9 }).to_string();
        let (s, _, b) = call("POST", "/api/render", &JSON, &body);
        assert_eq!((s, b.contains("\"stale\":true")), (200, true), "{b}");
        let body = serde_json::json!({ "text": "# newer", "client": "tab-render", "seq": 11 }).to_string();
        let (s, _, b) = call("POST", "/api/render", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(!b.contains("\"stale\":true"), "{b}");
        assert!(b.contains("newer"), "{b}");
    }

    #[test]
    fn flagged_files_open_read_only_and_refuse_saves() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("utf16.md", vec![0xFF, 0xFE, b'h', 0, b'i', 0]),
            ("nul.md", b"ab\0cd".to_vec()),
            ("bad.md", vec![0x80, 0x81, 0x82]),
        ];
        for (name, bytes) in cases {
            let f = dir().join(name);
            std::fs::write(&f, &bytes).unwrap();
            let body = serde_json::json!({ "path": f }).to_string();
            let (s, _, b) = call("POST", "/api/filemeta", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            assert!(b.contains("\"readonly\":true") && b.contains("\"reason\":\""), "{b}");
            let (s, _, b) = call("POST", "/api/read", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            assert!(b.contains("\"readonly\":true"), "{b}");
            // a save would replace non-text bytes with text: refused, file untouched
            let body = serde_json::json!({ "path": f, "content": "hello\n" }).to_string();
            let (s, _, b) = call("POST", "/api/save", &JSON, &body);
            assert_eq!(s, 409, "{b}");
            assert_eq!(std::fs::read(&f).unwrap(), bytes, "{name} changed on disk");
            // Save As to a new path is still allowed
            let fresh = dir().join(format!("fresh-{name}"));
            let body = serde_json::json!({ "path": fresh, "content": "hello\n" }).to_string();
            let (s, _, b) = call("POST", "/api/saveas", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "hello\n");
        }
        // a UTF-8 file with a UTF-8 BOM (not UTF-16) stays editable
        let bom = dir().join("bom.md");
        std::fs::write(&bom, b"\xEF\xBB\xBF# hi\n").unwrap();
        let body = serde_json::json!({ "path": bom }).to_string();
        let (s, _, b) = call("POST", "/api/filemeta", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"readonly\":false"), "{b}");
    }

    #[test]
    fn read_then_save_keeps_lf_and_crlf_bytes_identical() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        for (name, bytes) in [
            ("lf.md", b"one\ntwo\n".to_vec()),
            ("crlf.md", b"one\r\ntwo\r\n".to_vec()),
        ] {
            let f = dir().join(name);
            std::fs::write(&f, &bytes).unwrap();
            let body = serde_json::json!({ "path": f }).to_string();
            let (s, _, b) = call("POST", "/api/read", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            let v: serde_json::Value = serde_json::from_str(&b).unwrap();
            let content = v["content"].as_str().unwrap();
            let body = serde_json::json!({ "path": f, "content": content }).to_string();
            let (s, _, _) = call("POST", "/api/save", &JSON, &body);
            assert_eq!(s, 200);
            assert_eq!(std::fs::read(&f).unwrap(), bytes, "{name} bytes changed");
        }
    }

    #[test]
    fn concurrent_saves_serialize_and_backups_are_created_and_pruned() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("race.md");
        std::fs::write(&f, "# old\n").unwrap();
        let a = serde_json::json!({ "path": f, "content": "# a\n" }).to_string();
        let b = serde_json::json!({ "path": f, "content": "# b\n" }).to_string();
        let fa = f.clone();
        std::thread::scope(|scope| {
            let ha = scope.spawn(|| call("POST", "/api/save", &JSON, &a));
            let hb = scope.spawn(|| call("POST", "/api/save", &JSON, &b));
            let sa = ha.join().unwrap();
            let sb = hb.join().unwrap();
            assert_eq!((sa.0, sb.0), (200, 200), "{sa:?} {sb:?}");
            let _ = fa;
        });
        let final_text = std::fs::read_to_string(&f).unwrap();
        assert!(final_text == "# a\n" || final_text == "# b\n", "{final_text:?}");

        // one more save: the previous bytes are copied aside first
        let body = serde_json::json!({ "path": f, "content": "# final\n" }).to_string();
        let (s, _, out) = call("POST", "/api/save", &JSON, &body);
        assert_eq!(s, 200, "{out}");
        let backups = dir().join(".sturdy-editor-backups");
        let mut found_previous = false;
        for e in std::fs::read_dir(&backups).unwrap() {
            let p = e.unwrap().path();
            if std::fs::read_to_string(&p).unwrap_or_default() == final_text {
                found_previous = true;
            }
        }
        assert!(found_previous, "no backup holds the previous bytes");

        // the newest ~50 backups are kept
        for n in 0..55 {
            let p = dir().join(format!("prune-{n}.md"));
            std::fs::write(&p, b"before\n").unwrap();
            let body = serde_json::json!({ "path": p, "content": "after\n" }).to_string();
            let (s, _, body_out) = call("POST", "/api/save", &JSON, &body);
            assert_eq!(s, 200, "{body_out}");
        }
        let count = std::fs::read_dir(&backups)
            .unwrap()
            .filter(|e| e.as_ref().unwrap().path().extension().and_then(|x| x.to_str()) == Some("bak"))
            .count();
        assert!(count <= 50, "{count} backups kept");
        assert!(count >= 1);
    }

    #[test]
    fn open_reports_kind_without_approving_folders() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();

        // a file -> { ok, kind: "file", path } and it becomes readable through /api/read
        let outside_file = std::env::temp_dir().join(format!("md-editor-open-file-{}.md", std::process::id()));
        std::fs::write(&outside_file, "# open\n").unwrap();
        let body = serde_json::json!({ "path": outside_file }).to_string();
        let (s, _, b) = call("POST", "/api/open", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["ok"], true, "{b}");
        assert_eq!(v["kind"], "file", "{b}");
        assert_eq!(v["path"], outside_file.to_string_lossy().as_ref(), "{b}");
        let (s, _, b) = call("POST", "/api/read", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("# open"), "{b}");

        // a folder -> { ok, kind: "dir" } and it is NOT approved (a later /api/read of a file
        // inside it outside the root still fails with 403)
        let outside_dir = std::env::temp_dir().join(format!("md-editor-open-dir-{}", std::process::id()));
        std::fs::create_dir_all(&outside_dir).unwrap();
        let inside = outside_dir.join("secret.md");
        std::fs::write(&inside, "secret").unwrap();
        let folder_body = serde_json::json!({ "path": outside_dir }).to_string();
        let (s, _, b) = call("POST", "/api/open", &JSON, &folder_body);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["ok"], true, "{b}");
        assert_eq!(v["kind"], "dir", "{b}");
        assert_eq!(v["path"], outside_dir.to_string_lossy().as_ref(), "{b}");
        let inside_body = serde_json::json!({ "path": inside }).to_string();
        let (s, _, b) = call("POST", "/api/read", &JSON, &inside_body);
        assert_eq!(s, 403, "{b}");
        assert!(b.contains("\"outside\":true"), "{b}");

        // an unsupported file type -> 400 "That file type is not supported"
        let weird = dir().join("open-kind.weird");
        std::fs::write(&weird, "x").unwrap();
        let weird_body = serde_json::json!({ "path": weird }).to_string();
        let (s, _, b) = call("POST", "/api/open", &JSON, &weird_body);
        assert_eq!(s, 400, "{b}");
        assert!(b.contains("That file type is not supported"), "{b}");

        // a missing path -> 404
        let missing = serde_json::json!({ "path": dir().join("open-kind-missing.md") }).to_string();
        let (s, _, b) = call("POST", "/api/open", &JSON, &missing);
        assert_eq!(s, 404, "{b}");
    }

    #[test]
    fn fileinfo_policy_and_reveal_refusals() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("info.md");
        std::fs::write(&f, b"hello\n").unwrap();
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/fileinfo", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"bytes\":6") && b.contains("\"mtime\":\""), "{b}");
        // missing file: 404 for both routes (reveal refuses before it ever shells out)
        let missing = serde_json::json!({ "path": dir().join("nope.md") }).to_string();
        assert_eq!(call("POST", "/api/fileinfo", &JSON, &missing).0, 404);
        assert_eq!(call("POST", "/api/reveal", &JSON, &missing).0, 404);
        // outside the root and unapproved: the outside error shape
        let outside = serde_json::json!({ "path": "/etc/hosts" }).to_string();
        let (s, _, b) = call("POST", "/api/fileinfo", &JSON, &outside);
        assert_eq!((s, b.contains("\"outside\":true")), (403, true), "{b}");
        assert_eq!(call("POST", "/api/reveal", &JSON, &outside).0, 403);
    }

    #[test]
    fn link_open_anchors_references_and_rejections() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let text = "# Hello, **World**!\n\n## Section Two\n\n[ref][id]\n\n[id]: #section-two\n";
        let render = serde_json::json!({ "text": text }).to_string();
        let (s, _, b) = call("POST", "/api/render", &JSON, &render);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("<h1 id=\\\"hello-world\\\">"), "{b}");
        assert!(b.contains("<h2 id=\\\"section-two\\\">"), "{b}");
        // anchor lookup (text fallback when the tab has no session yet)
        let body = serde_json::json!({ "href": "#section-two", "text": text }).to_string();
        let (s, _, b) = call("POST", "/api/link/open", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"kind\":\"anchor\"") && b.contains("\"found\":true") && b.contains("\"slug\":\"section-two\""), "{b}");
        // reference-style link resolves to the anchor definition
        let body = serde_json::json!({ "ref": "id", "text": text }).to_string();
        let (s, _, b) = call("POST", "/api/link/open", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"kind\":\"anchor\"") && b.contains("\"found\":true"), "{b}");
        // unknown reference, dangerous scheme, missing local file
        let body = serde_json::json!({ "ref": "nope", "text": text }).to_string();
        assert_eq!(call("POST", "/api/link/open", &JSON, &body).0, 404);
        let body = serde_json::json!({ "href": "javascript:alert(1)" }).to_string();
        assert_eq!(call("POST", "/api/link/open", &JSON, &body).0, 400);
        let body = serde_json::json!({ "href": "missing-file.md" }).to_string();
        assert_eq!(call("POST", "/api/link/open", &JSON, &body).0, 404);
    }

    #[test]
    fn range_requests_and_bad_input() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("clip.mp4");
        std::fs::write(&f, vec![7u8; 5000]).unwrap();
        let target = format!("/media{}", f.display());
        let (s, h, b) = call("GET", &target, &[("Host", "app"), ("Range", "bytes=0-99")], "");
        assert_eq!(s, 206, "{b}");
        assert!(h.to_lowercase().contains("content-range"), "{h}");
        assert_eq!(b.len(), 100);
        // garbage meta is an error code, not a crash
        let mut out = MdResponse { status: 0, headers: MdBuf::EMPTY, body: MdBuf::EMPTY };
        assert_eq!(md_request(b"nope".as_ptr(), 4, std::ptr::null(), 0, &mut out), MD_ERR_BAD_INPUT);
        md_response_free(&mut out);
    }

    /* ---------- document sessions (docsession.rs) ---------- */

    fn doc_open(client: &str, path: Option<&std::path::Path>) -> serde_json::Value {
        let body = serde_json::json!({ "client": client, "path": path.map(|p| p.to_string_lossy().into_owned()) }).to_string();
        let (s, _, b) = call("POST", "/api/doc/open", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        serde_json::from_str(&b).unwrap()
    }

    fn doc_delta(client: &str, rev: u64, edits: serde_json::Value, len: usize) -> serde_json::Value {
        let body = serde_json::json!({ "client": client, "rev": rev, "edits": edits, "len": len }).to_string();
        let (s, _, b) = call("POST", "/api/doc/delta", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        serde_json::from_str(&b).unwrap()
    }

    /// A delta that must be acked (never a silent resync).
    fn doc_delta_ok(client: &str, rev: u64, edits: serde_json::Value, len: usize) -> u64 {
        let v = doc_delta(client, rev, edits, len);
        let r = v["rev"].as_u64().unwrap_or_else(|| panic!("delta was not acked: {v}"));
        assert_eq!(r, rev + 1, "{v}");
        r
    }

    fn doc_text_all(client: &str) -> String {
        let mut out = String::new();
        let mut offset = 0u64;
        loop {
            let body = serde_json::json!({ "client": client, "offset": offset, "length": 4096 }).to_string();
            let (s, _, b) = call("POST", "/api/doc/text", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            let v: serde_json::Value = serde_json::from_str(&b).unwrap();
            out.push_str(v["content"].as_str().unwrap());
            offset = v["next"].as_u64().unwrap();
            if v["done"].as_bool().unwrap() {
                break;
            }
        }
        out
    }

    /// Pushes the target session out of the LRU cap (8) by opening dummies, the way a busy
    /// helper evicts idle tabs. The journal on disk is unaffected.
    fn evict_session(target: &str) {
        for i in 0..9 {
            let body = serde_json::json!({ "client": format!("dummy-{target}-{i}") }).to_string();
            let (s, _, b) = call("POST", "/api/doc/open", &JSON, &body);
            assert_eq!(s, 200, "{b}");
        }
    }

    #[test]
    fn doc_session_roundtrip_and_journal_recovery() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("sess.md");
        std::fs::write(&f, "hello world\n").unwrap();

        let v = doc_open("sess-1", Some(&f));
        assert_eq!((v["rev"].as_u64(), v["resumed"].as_bool(), v["readonly"].as_bool()), (Some(0), Some(false), Some(false)), "{v}");
        assert_eq!((v["len"].as_u64(), v["bytes"].as_u64()), (Some(12), Some(12)), "{v}");

        // one keystroke: "!" before the newline
        doc_delta_ok("sess-1", 0, serde_json::json!([{ "from": 11, "to": 11, "insert": "!" }]), 13);
        assert_eq!(doc_text_all("sess-1"), "hello world!\n");

        // helper restart / eviction: the journal recovers every acked edit
        evict_session("sess-1");
        let v = doc_open("sess-1", Some(&f));
        assert_eq!((v["rev"].as_u64(), v["resumed"].as_bool()), (Some(1), Some(true)), "{v}");
        assert_eq!(doc_text_all("sess-1"), "hello world!\n");

        // a second burst composes onto the recovered rev
        doc_delta_ok("sess-1", 1, serde_json::json!([{ "from": 0, "to": 0, "insert": ">> " }]), 16);
        assert_eq!(doc_text_all("sess-1"), ">> hello world!\n");
    }

    #[test]
    fn doc_baseline_reads_the_flushed_baseline_in_chunks() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("baseline.md");
        let raw = format!("\u{feff}{}", "héllo wörld\r\n".repeat(400));
        let expected = "héllo wörld\n".repeat(400);
        std::fs::write(&f, raw).unwrap();
        doc_open("baseline-1", Some(&f));

        let read_baseline = |client: &str| -> String {
            let mut out = String::new();
            let mut offset = 0u64;
            let mut chunks = 0;
            loop {
                let body = serde_json::json!({ "client": client, "offset": offset, "length": 4096 }).to_string();
                let (s, _, b) = call("POST", "/api/doc/baseline", &JSON, &body);
                assert_eq!(s, 200, "{b}");
                let v: serde_json::Value = serde_json::from_str(&b).unwrap();
                out.push_str(v["content"].as_str().unwrap());
                let next = v["next"].as_u64().unwrap();
                let done = v["done"].as_bool().unwrap();
                assert!(next > offset, "chunk made no progress: {v}");
                offset = next;
                chunks += 1;
                if done {
                    assert_eq!(offset as usize, out.len(), "{v}");
                    break;
                }
                assert!(chunks < 100, "too many chunks");
            }
            assert!(chunks > 1, "expected multiple 4 KiB chunks");
            out
        };

        // The baseline is the file text: LF-normalized, BOM stripped, read in chunks.
        assert_eq!(read_baseline("baseline-1"), expected);

        // After a delta the baseline is still the file, not the mirror.
        let len16 = expected.encode_utf16().count();
        doc_delta_ok("baseline-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), len16 + 1);
        assert_eq!(doc_text_all("baseline-1"), format!("x{expected}"));
        assert_eq!(read_baseline("baseline-1"), expected);

        // After a flush the baseline is the flushed text.
        let body = serde_json::json!({ "client": "baseline-1", "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/doc/flush", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert_eq!(read_baseline("baseline-1"), format!("x{expected}"));
    }

    #[test]
    fn doc_session_astral_plane_edits() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("emoji.md");
        std::fs::write(&f, "a\u{1F600}b\n").unwrap();   // UTF-16: a=0, emoji=1..2, b=3, \n=4
        doc_open("emoji-1", Some(&f));

        // insert after the 4-byte char (UTF-16 offset 3)
        let v = doc_delta("emoji-1", 0, serde_json::json!([{ "from": 3, "to": 3, "insert": "X" }]), 6);
        assert_eq!(v["rev"].as_u64(), Some(1), "{v}");
        assert_eq!(doc_text_all("emoji-1"), "a\u{1F600}Xb\n");
        // insert before it (UTF-16 offset 1)
        let v = doc_delta("emoji-1", 1, serde_json::json!([{ "from": 1, "to": 1, "insert": "Y" }]), 7);
        assert_eq!(v["rev"].as_u64(), Some(2), "{v}");
        assert_eq!(doc_text_all("emoji-1"), "aY\u{1F600}Xb\n");
        // replace across it: UTF-16 [1,5) = Y + emoji + X, b stays
        let v = doc_delta("emoji-1", 2, serde_json::json!([{ "from": 1, "to": 5, "insert": "\u{1F680}" }]), 5);
        assert_eq!(v["rev"].as_u64(), Some(3), "{v}");
        assert_eq!(doc_text_all("emoji-1"), "a\u{1F680}b\n");

        // recovery keeps the astral offsets right
        evict_session("emoji-1");
        doc_open("emoji-1", Some(&f));
        assert_eq!(doc_text_all("emoji-1"), "a\u{1F680}b\n");
    }

    #[test]
    fn doc_session_stale_rev_and_len_mismatch_resync_without_touching_the_mirror() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("stale.md");
        std::fs::write(&f, "base\n").unwrap();
        doc_open("stale-1", Some(&f));
        doc_delta_ok("stale-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 6);
        assert_eq!(doc_text_all("stale-1"), "xbase\n");

        // stale rev: rejected, mirror unchanged
        let v = doc_delta("stale-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "BAD" }]), 9);
        assert_eq!(v.get("resync").and_then(|x| x.as_bool()), Some(true), "{v}");
        assert_eq!(doc_text_all("stale-1"), "xbase\n");

        // post-change UTF-16 length mismatch: rejected, mirror unchanged
        let v = doc_delta("stale-1", 1, serde_json::json!([{ "from": 0, "to": 0, "insert": "y" }]), 99);
        assert_eq!(v.get("resync").and_then(|x| x.as_bool()), Some(true), "{v}");
        assert_eq!(doc_text_all("stale-1"), "xbase\n");

        // unknown client: resync
        let v = doc_delta("stale-nobody", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "z" }]), 1);
        assert_eq!(v.get("resync").and_then(|x| x.as_bool()), Some(true), "{v}");
    }

    #[test]
    fn doc_session_two_clients_same_file_are_independent() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("shared.md");
        std::fs::write(&f, "shared\n").unwrap();
        doc_open("shared-a", Some(&f));
        doc_open("shared-b", Some(&f));
        doc_delta_ok("shared-a", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "A" }]), 8);
        doc_delta_ok("shared-b", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "B" }]), 8);
        assert_eq!(doc_text_all("shared-a"), "Ashared\n");
        assert_eq!(doc_text_all("shared-b"), "Bshared\n");
        // each recovers its own journal
        evict_session("shared");
        doc_open("shared-a", Some(&f));
        doc_open("shared-b", Some(&f));
        assert_eq!(doc_text_all("shared-a"), "Ashared\n");
        assert_eq!(doc_text_all("shared-b"), "Bshared\n");
    }

    #[test]
    fn doc_session_unlinked_draft_survives_reopen() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let v = doc_open("unlinked-1", None);
        assert_eq!(v["rev"].as_u64(), Some(0), "{v}");
        // first edit of an unlinked document carries the current text (full replace)
        doc_delta_ok("unlinked-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "draft text\n" }]), 11);
        evict_session("unlinked-1");
        let v = doc_open("unlinked-1", None);
        assert_eq!(v["resumed"].as_bool(), Some(true), "{v}");
        assert_eq!(doc_text_all("unlinked-1"), "draft text\n");
    }

    #[test]
    fn doc_session_crlf_file_reports_crlf_and_holds_lf() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("crlf-sess.md");
        std::fs::write(&f, "one\r\ntwo\r\n").unwrap();
        let v = doc_open("crlf-sess", Some(&f));
        assert_eq!(v["crlf"].as_bool(), Some(true), "{v}");
        assert_eq!(doc_text_all("crlf-sess"), "one\ntwo\n");
        // a BOM is stripped and never comes back
        let f2 = dir().join("bom-sess.md");
        std::fs::write(&f2, b"\xEF\xBB\xBFhi\n").unwrap();
        doc_open("bom-sess", Some(&f2));
        assert_eq!(doc_text_all("bom-sess"), "hi\n");
    }

    #[test]
    fn doc_session_snapshot_wins_over_externally_changed_file() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("ext-a.md");
        std::fs::write(&f, "v1\n").unwrap();
        doc_open("ext-a", Some(&f));
        doc_delta_ok("ext-a", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "edited " }]), 10);
        // tab suspension: the whole version is cached in the journal
        let body = serde_json::json!({ "client": "ext-a" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        // another app rewrites the file while the tab is gone
        std::fs::write(&f, "COMPLETELY DIFFERENT AND LONGER\n").unwrap();
        evict_session("ext-a");
        let v = doc_open("ext-a", Some(&f));
        assert_eq!((v["resumed"].as_bool(), v["dirty"].as_bool()), (Some(true), Some(true)), "{v}");
        // the cached whole version (the user's text) is what comes back, never mangled
        assert_eq!(doc_text_all("ext-a"), "edited v1\n");

        // without a snapshot there is nothing safe to replay onto foreign content:
        // the file wins and the entries are dropped
        let f2 = dir().join("ext-b.md");
        std::fs::write(&f2, "v1\n").unwrap();
        doc_open("ext-b", Some(&f2));
        doc_delta("ext-b", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "edited " }]), 10);
        std::fs::write(&f2, "EXTERNAL CONTENT\n").unwrap();
        evict_session("ext-b");
        let v = doc_open("ext-b", Some(&f2));
        assert_eq!(v["resumed"].as_bool(), Some(false), "{v}");
        assert_eq!(doc_text_all("ext-b"), "EXTERNAL CONTENT\n");
    }

    #[test]
    fn doc_check_auto_reloads_clean_and_resolves_dirty() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // clean: an external change is reloaded automatically
        let f = dir().join("check-clean.md");
        std::fs::write(&f, "v1\n").unwrap();
        doc_open("check-clean", Some(&f));
        std::fs::write(&f, "v2\n").unwrap();
        let body = serde_json::json!({ "client": "check-clean" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/check", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!((v["changed"].as_bool(), v["dirty"].as_bool(), v["reloaded"].as_bool()), (Some(true), Some(false), Some(true)), "{v}");
        assert_eq!(v["rev"].as_u64(), Some(0), "{v}");
        assert_eq!(doc_text_all("check-clean"), "v2\n");
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
        assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "{b}");
        let (s, _, b) = call("POST", "/api/doc/check", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v["changed"].as_bool(), Some(false), "{v}");

        // dirty: check reports the conflict; accept-disk keeps the draft and lets Save overwrite
        let f2 = dir().join("check-dirty.md");
        std::fs::write(&f2, "v1\n").unwrap();
        doc_open("check-dirty", Some(&f2));
        doc_delta_ok("check-dirty", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "draft " }]), 9);
        std::fs::write(&f2, "v2\n").unwrap();
        let body2 = serde_json::json!({ "client": "check-dirty" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/check", &JSON, &body2);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!((v["changed"].as_bool(), v["dirty"].as_bool(), v["reloaded"].as_bool()), (Some(true), Some(true), Some(false)), "{v}");
        assert_eq!(doc_text_all("check-dirty"), "draft v1\n");
        let (s, _, b) = call("POST", "/api/doc/accept-disk", &JSON, &body2);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"dirty\":true"), "{b}");
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body2);
        assert_eq!((s, b.contains("\"dirty\":true")), (200, true), "{b}");
        let (s, _, b) = call("POST", "/api/doc/flush", &JSON, &body2);
        assert_eq!(s, 200, "{b}");
        assert_eq!(std::fs::read_to_string(&f2).unwrap(), "draft v1\n");

        // dirty: discard reloads the disk copy and clears dirty
        let f3 = dir().join("check-discard.md");
        std::fs::write(&f3, "v1\n").unwrap();
        doc_open("check-discard", Some(&f3));
        doc_delta_ok("check-discard", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "draft " }]), 9);
        std::fs::write(&f3, "v2\n").unwrap();
        let body3 = serde_json::json!({ "client": "check-discard" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/reload", &JSON, &body3);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!((v["reloaded"].as_bool(), v["dirty"].as_bool()), (Some(true), Some(false)), "{v}");
        assert_eq!(doc_text_all("check-discard"), "v2\n");
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body3);
        assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "{b}");
    }

    #[test]
    fn doc_open_reports_disk_changed_only_for_dirty_drafts() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // dirty snapshot + external change: draft kept, diskChanged reported
        let f = dir().join("open-changed-dirty.md");
        std::fs::write(&f, "v1\n").unwrap();
        doc_open("open-changed-dirty", Some(&f));
        doc_delta_ok("open-changed-dirty", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "draft " }]), 9);
        let body = serde_json::json!({ "client": "open-changed-dirty" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        std::fs::write(&f, "v2\n").unwrap();
        evict_session("open-changed-dirty");
        let v = doc_open("open-changed-dirty", Some(&f));
        assert_eq!((v["resumed"].as_bool(), v["dirty"].as_bool(), v["diskChanged"].as_bool()), (Some(true), Some(true), Some(true)), "{v}");
        assert_eq!(doc_text_all("open-changed-dirty"), "draft v1\n");

        // clean snapshot + external change: disk wins silently
        let f2 = dir().join("open-changed-clean.md");
        std::fs::write(&f2, "v1\n").unwrap();
        doc_open("open-changed-clean", Some(&f2));
        let body2 = serde_json::json!({ "client": "open-changed-clean" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body2);
        assert_eq!(s, 200, "{b}");
        std::fs::write(&f2, "v2\n").unwrap();
        evict_session("open-changed-clean");
        let v = doc_open("open-changed-clean", Some(&f2));
        assert_eq!((v["resumed"].as_bool(), v["dirty"].as_bool(), v["diskChanged"].as_bool()), (Some(false), Some(false), Some(false)), "{v}");
        assert_eq!(doc_text_all("open-changed-clean"), "v2\n");

        // dirty snapshot + metadata-only touch (same bytes): no diskChanged
        let f3 = dir().join("open-touched-dirty.md");
        std::fs::write(&f3, "v1\n").unwrap();
        doc_open("open-touched-dirty", Some(&f3));
        doc_delta_ok("open-touched-dirty", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "draft " }]), 9);
        let body3 = serde_json::json!({ "client": "open-touched-dirty" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body3);
        assert_eq!(s, 200, "{b}");
        std::thread::sleep(Duration::from_millis(5));
        std::fs::write(&f3, "v1\n").unwrap();
        evict_session("open-touched-dirty");
        let v = doc_open("open-touched-dirty", Some(&f3));
        assert_eq!((v["resumed"].as_bool(), v["dirty"].as_bool(), v["diskChanged"].as_bool()), (Some(true), Some(true), Some(false)), "{v}");
        assert_eq!(doc_text_all("open-touched-dirty"), "draft v1\n");
    }

    #[test]
    fn doc_history_roundtrip_and_cleanup() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let client = "history-1";
        let payload = r#"{"session":"s","doc":"d","ready":true,"state":"{}"}"#;

        // sethistory stores the payload; doc/open returns it.
        let body = serde_json::json!({ "client": client, "json": payload }).to_string();
        let (s, _, b) = call("POST", "/api/doc/sethistory", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v = doc_open(client, None);
        assert_eq!(v["history"].as_str(), Some(payload), "{v}");

        // The cap is the page's UTF-16 length guard, not a UTF-8 byte count: a CJK payload over
        // 2 MB of bytes but under 1.5M UTF-16 code units is still accepted.
        let cjk = "字".repeat(700_000);
        let body = serde_json::json!({ "client": client, "json": cjk }).to_string();
        let (s, _, b) = call("POST", "/api/doc/sethistory", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v = doc_open(client, None);
        assert_eq!(v["history"].as_str().map(|h| h.chars().count()), Some(700_000), "{v}");

        // An empty json removes it.
        let body = serde_json::json!({ "client": client, "json": "" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/sethistory", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v = doc_open(client, None);
        assert_eq!(v["history"], serde_json::Value::Null, "{v}");

        // A payload above the cap is refused with 413 and leaves the stored file untouched.
        let body = serde_json::json!({ "client": client, "json": payload }).to_string();
        assert_eq!(call("POST", "/api/doc/sethistory", &JSON, &body).0, 200);
        let big = "x".repeat(1_500_001);
        let body = serde_json::json!({ "client": client, "json": big }).to_string();
        let (s, _, b) = call("POST", "/api/doc/sethistory", &JSON, &body);
        assert_eq!(s, 413, "{b}");
        let v = doc_open(client, None);
        assert_eq!(v["history"].as_str(), Some(payload), "{v}");

        // Invalid client ids are refused like the other document routes.
        let body = serde_json::json!({ "client": "", "json": payload }).to_string();
        assert_eq!(call("POST", "/api/doc/sethistory", &JSON, &body).0, 400);

        // The 30-day GC also removes stale history files (not just journals).
        let stale = crate::docsession::drafts_dir()
            .join(format!("{}.history", crate::api::fnv1a_hex("history-stale")));
        std::fs::create_dir_all(stale.parent().unwrap()).unwrap();
        std::fs::write(&stale, "old").unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(31 * 24 * 3600);
        std::fs::File::options().write(true).open(&stale).unwrap().set_modified(old).unwrap();
        crate::docsession::gc_journals(&crate::docsession::journal_path("history-keep", None));
        assert!(!stale.exists());
    }

    #[test]
    fn doc_session_reopen_identical_content_is_clean_after_external_touch() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("identical-reopen.md");
        std::fs::write(&f, "same\n").unwrap();
        doc_open("identical-1", Some(&f));
        // edit then undo back to the file content, then cache the whole version
        doc_delta_ok("identical-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 6);
        doc_delta_ok("identical-1", 1, serde_json::json!([{ "from": 0, "to": 1, "insert": "" }]), 5);
        let body = serde_json::json!({ "client": "identical-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        // another app rewrites the same bytes (new mtime)
        std::thread::sleep(Duration::from_millis(5));
        std::fs::write(&f, "same\n").unwrap();
        evict_session("identical-1");
        let v = doc_open("identical-1", Some(&f));
        assert_eq!((v["resumed"].as_bool(), v["dirty"].as_bool()), (Some(false), Some(false)), "{v}");
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
        assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "{b}");
    }

    #[test]
    fn doc_session_dirty_snapshot_resumes_when_file_unchanged() {
        // The tab-suspension case: a dirty tab snapshots, the helper restarts, the file is
        // untouched — the cached whole version must come back, not be treated as a clean cache.
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("snap-resume.md");
        std::fs::write(&f, "base\n").unwrap();
        doc_open("snap-resume", Some(&f));
        doc_delta_ok("snap-resume", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 6);
        let body = serde_json::json!({ "client": "snap-resume" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        evict_session("snap-resume");
        let v = doc_open("snap-resume", Some(&f));
        assert_eq!((v["rev"].as_u64(), v["resumed"].as_bool(), v["dirty"].as_bool()), (Some(1), Some(true), Some(true)), "{v}");
        assert_eq!(doc_text_all("snap-resume"), "xbase\n");
        // typing continues from the recovered rev
        doc_delta_ok("snap-resume", 1, serde_json::json!([{ "from": 6, "to": 6, "insert": "!" }]), 7);
        assert_eq!(doc_text_all("snap-resume"), "xbase\n!");
    }

    #[test]
    fn doc_session_clean_journal_is_cleared_and_close_ends_a_session() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("clean.md");
        std::fs::write(&f, "clean\n").unwrap();
        doc_open("clean-1", Some(&f));
        // a snapshot of a clean session holds nothing beyond the file
        let body = serde_json::json!({ "client": "clean-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/snapshot", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        evict_session("clean-1");
        let v = doc_open("clean-1", Some(&f));
        assert_eq!((v["rev"].as_u64(), v["resumed"].as_bool()), (Some(0), Some(false)), "{v}");
        assert_eq!(doc_text_all("clean-1"), "clean\n");

        // close drops the session and its journal; the next delta asks for a resync
        doc_delta_ok("clean-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 7);
        let body = serde_json::json!({ "client": "clean-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/close", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v = doc_delta("clean-1", 1, serde_json::json!([{ "from": 0, "to": 0, "insert": "y" }]), 8);
        assert_eq!(v.get("resync").and_then(|x| x.as_bool()), Some(true), "{v}");
        // reopening starts from the file, not from the closed tab's journal
        let v = doc_open("clean-1", Some(&f));
        assert_eq!(v["resumed"].as_bool(), Some(false), "{v}");
        assert_eq!(doc_text_all("clean-1"), "clean\n");
    }

    #[test]
    fn doc_session_stats_dirty_render_and_diff() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("views.md");
        let md = "# Title\n\nA paragraph with words.\n\n```rust\nfn main() {}\n```\n\nTail.\n";
        std::fs::write(&f, md).unwrap();
        doc_open("views-1", Some(&f));

        // stats match text_stats on the same content
        let body = serde_json::json!({ "client": "views-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/stats", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let v: serde_json::Value = serde_json::from_str(&b).unwrap();
        let body = serde_json::json!({ "text": md }).to_string();
        let (_, _, b2) = call("POST", "/api/stats", &JSON, &body);
        let v2: serde_json::Value = serde_json::from_str(&b2).unwrap();
        assert_eq!(v["words"], v2["words"], "{v} vs {v2}");
        assert_eq!(v["chars"], v2["chars"], "{v} vs {v2}");
        assert_eq!(v["lines"], v2["lines"], "{v} vs {v2}");

        // dirty: clean now, flips on delta, content-compared (undoing back clears it)
        let body = serde_json::json!({ "client": "views-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
        assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "{b}");
        doc_delta_ok("views-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), md.len() + 1);
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
        assert_eq!((s, b.contains("\"dirty\":true")), (200, true), "{b}");

        // diff answers the CM6 Change shape (the replay property is tested below)
        let body = serde_json::json!({ "client": "views-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/diff", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let dv: serde_json::Value = serde_json::from_str(&b).unwrap();
        let changes = dv["changes"].as_array().unwrap();
        assert!(!changes.is_empty(), "{dv}");
        for ch in changes {
            let c = ch.as_array().unwrap();
            assert_eq!(c.len(), 4, "{ch}");
            assert!(c[0].as_u64() <= c[1].as_u64() && c[2].as_u64() <= c[3].as_u64(), "{ch}");
        }

        // undoing back to the original clears dirty (content-compared, not rev-compared)
        doc_delta_ok("views-1", 1, serde_json::json!([{ "from": 0, "to": 1, "insert": "" }]), md.len());
        let body = serde_json::json!({ "client": "views-1" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
        assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "undoing back to the original must clear dirty: {b}");
        let (_, _, b) = call("POST", "/api/doc/diff", &JSON, &body);
        let dv: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(dv["changes"].as_array().unwrap().len(), 0, "diff of identical ropes must be empty: {dv}");

        // render: same block hashes as /api/render for the same text, and the DOM contract holds
        let body = serde_json::json!({ "client": "views-1", "seq": 1 }).to_string();
        let (s, _, b) = call("POST", "/api/doc/render", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let rv: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(rv["windowed"].as_bool(), Some(false), "{rv}");
        let body = serde_json::json!({ "text": md, "client": "views-render-other", "seq": 1 }).to_string();
        let (_, _, b2) = call("POST", "/api/render", &JSON, &body);
        let rv2: serde_json::Value = serde_json::from_str(&b2).unwrap();
        let h1: Vec<&str> = rv["blocks"].as_array().unwrap().iter().map(|x| x["h"].as_str().unwrap()).collect();
        let h2: Vec<&str> = rv2["blocks"].as_array().unwrap().iter().map(|x| x["h"].as_str().unwrap()).collect();
        assert_eq!(h1, h2, "doc/render hashes must equal /api/render hashes");
        let html: String = rv["blocks"].as_array().unwrap().iter().map(|x| x["html"].as_str().unwrap()).collect();
        assert!(html.contains("class=\"codeblock\"") && html.contains("class=\"copy\""), "{html}");

        // stale seq skipping works on the session route too
        let body = serde_json::json!({ "client": "views-1", "seq": 1 }).to_string();
        let (s, _, b) = call("POST", "/api/doc/render", &JSON, &body);
        assert_eq!((s, b.contains("\"stale\":true")), (200, true), "{b}");
    }

    #[test]
    fn doc_blank_reports_whitespace_only_unlinked_drafts() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let blank = |client: &str| -> bool {
            let body = serde_json::json!({ "client": client }).to_string();
            let (s, _, b) = call("POST", "/api/doc/blank", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            serde_json::from_str::<serde_json::Value>(&b).unwrap()["blank"].as_bool().unwrap()
        };

        // a fresh unlinked draft is blank
        doc_open("blank-1", None);
        assert!(blank("blank-1"));

        // text makes it non-blank
        doc_delta_ok("blank-1", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 1);
        assert!(!blank("blank-1"));

        // whitespace-only text is blank again (JavaScript's whitespace set, not Rust's)
        doc_delta_ok("blank-1", 1, serde_json::json!([{ "from": 0, "to": 1, "insert": " \n\t\u{a0}" }]), 4);
        assert!(blank("blank-1"));

        // a linked file is never blank, even when it is empty
        let f = dir().join("blank-empty.md");
        std::fs::write(&f, b"").unwrap();
        doc_open("blank-2", Some(&f));
        assert!(!blank("blank-2"));

        // an unknown client answers 409, like every other /api/doc/* route
        let body = serde_json::json!({ "client": "blank-nope" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/blank", &JSON, &body);
        assert_eq!(s, 409, "{b}");
    }

    #[test]
    fn doc_diff_replay_property_and_windowed_render() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // a document large enough to window (well over RENDER_WHOLE), paragraphs of unique lines
        let mut md = String::new();
        for i in 0..6000 {
            md.push_str(&format!("Paragraph {} — alpha beta gamma delta epsilon zeta.\n\n", i));
        }
        let f = dir().join("bigview.md");
        std::fs::write(&f, &md).unwrap();
        doc_open("bigview-1", Some(&f));

        // edits scattered through the document (positions are UTF-16, like CM6's)
        let utf16 = |s: &str, byte: usize| s[..byte].encode_utf16().count();
        let mut rev = 0u64;
        let mut len = md.encode_utf16().count();
        for i in [5usize, 300, 700] {
            let pos = utf16(&md, md.find(&format!("Paragraph {} —", i)).unwrap());
            doc_delta_ok("bigview-1", rev, serde_json::json!([{ "from": pos, "to": pos, "insert": ">> " }]), len + 3);
            rev += 1;
            len += 3;
        }

        // diff property: replaying the changes onto the baseline rope yields the mirror rope
        let (s, _, b) = call("POST", "/api/doc/diff", &JSON, &serde_json::json!({ "client": "bigview-1" }).to_string());
        assert_eq!(s, 200, "{b}");
        let dv: serde_json::Value = serde_json::from_str(&b).unwrap();
        let changes = dv["changes"].as_array().unwrap();
        let baseline = ropey::Rope::from_str(&md);
        let (_, _, b) = call("POST", "/api/doc/text", &JSON, &serde_json::json!({ "client": "bigview-1", "offset": 0, "length": 1048576 }).to_string());
        let tv: serde_json::Value = serde_json::from_str(&b).unwrap();
        let mirror = ropey::Rope::from_str(tv["content"].as_str().unwrap());
        let mut replay = baseline.clone();
        for ch in changes.iter().rev() {
            let c: [usize; 4] = serde_json::from_value(ch.clone()).unwrap();
            let from = replay.utf16_cu_to_char(c[0]);
            let to = replay.utf16_cu_to_char(c[1]);
            let ins: ropey::Rope = mirror.byte_slice(
                mirror.char_to_byte(mirror.utf16_cu_to_char(c[2]))..mirror.char_to_byte(mirror.utf16_cu_to_char(c[3])),
            ).into();
            replay.remove(from..to);
            replay.insert(from, &ins.to_string());
        }
        assert_eq!(replay, mirror, "replaying the diff onto the baseline must yield the mirror");

        // windowed render: contains the block holding `around` and both edges are cut
        let around = md[..md.find("Paragraph 3000 —").unwrap() + 10].encode_utf16().count();
        let body = serde_json::json!({ "client": "bigview-1", "seq": 2, "around": around }).to_string();
        let (s, _, b) = call("POST", "/api/doc/render", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let rv: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(rv["windowed"].as_bool(), Some(true), "{rv}");
        assert_eq!(rv["moreTop"].as_bool(), Some(true), "{rv}");
        assert_eq!(rv["moreBottom"].as_bool(), Some(true), "{rv}");
        let html: String = rv["blocks"].as_array().unwrap().iter().map(|x| x["html"].as_str().unwrap()).collect();
        assert!(html.contains("Paragraph 3000"), "the window must contain the block around the caret");
        assert!(!html.contains("Paragraph 5 —"), "the window must not contain the first paragraph");
        assert!(!html.contains("Paragraph 5999"), "the window must not contain the last paragraph");
    }

    #[test]
    fn doc_flush_is_byte_identical_to_read_then_save() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        for (name, bytes) in [
            ("lf-flush.md", b"one\ntwo\n".to_vec()),
            ("crlf-flush.md", b"one\r\ntwo\r\n".to_vec()),
        ] {
            let f = dir().join(name);
            std::fs::write(&f, &bytes).unwrap();

            // today's path: read -> save the same content back
            let body = serde_json::json!({ "path": f }).to_string();
            let (s, _, b) = call("POST", "/api/read", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            let v: serde_json::Value = serde_json::from_str(&b).unwrap();
            let body = serde_json::json!({ "path": f, "content": v["content"] }).to_string();
            let (s, _, sb) = call("POST", "/api/save", &JSON, &body);
            assert_eq!(s, 200, "{sb}");
            let expected = std::fs::read(&f).unwrap();

            // the session path: open -> edit -> flush must give the same bytes
            std::fs::write(&f, &bytes).unwrap();   // start over from the original bytes
            let client = format!("flush-1-{}", name);
            let v = doc_open(&client, Some(&f));
            let crlf = v["crlf"].as_bool().unwrap();
            // an edit that touches the first line (len is the post-change UTF-16 length)
            doc_delta_ok(&client, 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "# " }]), 10);
            let body = serde_json::json!({ "client": client }).to_string();
            let (s, _, b) = call("POST", "/api/doc/flush", &JSON, &body);
            assert_eq!(s, 200, "{b}");
            let got = std::fs::read(&f).unwrap();
            let want = if crlf { b"# one\r\ntwo\r\n".to_vec() } else { b"# one\ntwo\n".to_vec() };
            assert_eq!(got, want, "{name}: flush bytes");
            assert_ne!(got, expected, "{name}: sanity: the edit must have changed something");

            // after the flush the session is clean, and the journal is a flush marker
            let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
            assert_eq!((s, b.contains("\"dirty\":false")), (200, true), "{b}");
            // a later delta is unflushed again
            doc_delta_ok(&client, 1, serde_json::json!([{ "from": 0, "to": 0, "insert": "!" }]), 11);
            let (s, _, b) = call("POST", "/api/doc/dirty", &JSON, &body);
            assert_eq!((s, b.contains("\"dirty\":true")), (200, true), "{b}");
            // recovery after the flush: the file matches the marker, so the mirror is file + the
            // one unflushed entry — nothing acked is lost
            evict_session(&client);
            let v = doc_open(&client, Some(&f));
            assert_eq!((v["resumed"].as_bool(), v["rev"].as_u64()), (Some(true), Some(2)), "{v}");
            assert_eq!(doc_text_all(&client), "!# one\ntwo\n");
        }
    }

    #[test]
    fn doc_flush_refuses_non_utf8_on_disk_and_saveas_rekeys() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        // the file turns binary on disk: the flush is refused like save_impl, bytes untouched
        let f = dir().join("binary-flush.md");
        std::fs::write(&f, "text\n").unwrap();
        doc_open("flush-2", Some(&f));
        doc_delta_ok("flush-2", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "x" }]), 6);
        let binary = vec![0x80, 0x81, 0x82, 0x00];
        std::fs::write(&f, &binary).unwrap();
        let body = serde_json::json!({ "client": "flush-2" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/flush", &JSON, &body);
        assert_eq!(s, 409, "{b}");
        assert_eq!(std::fs::read(&f).unwrap(), binary, "the file must be untouched");

        // saveas re-keys the session: a later flush writes the new path
        let f2 = dir().join("rekeyed.md");
        let body = serde_json::json!({ "client": "flush-2", "path": f2, "overwrite": true }).to_string();
        let (s, _, b) = call("POST", "/api/doc/saveas", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert_eq!(std::fs::read_to_string(&f2).unwrap(), "xtext\n");
        // overwrite refusal keeps the 409 shape the page's Overwrite dialog expects
        let body = serde_json::json!({ "client": "flush-2", "path": f2, "overwrite": false }).to_string();
        let (s, _, b) = call("POST", "/api/doc/saveas", &JSON, &body);
        assert_eq!((s, b.contains("\"exists\":true")), (409, true), "{b}");
        // more edits, then flush: they land in the NEW file
        doc_delta_ok("flush-2", 1, serde_json::json!([{ "from": 6, "to": 6, "insert": "!" }]), 7);
        let body = serde_json::json!({ "client": "flush-2" }).to_string();
        let (s, _, b) = call("POST", "/api/doc/flush", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert_eq!(std::fs::read_to_string(&f2).unwrap(), "xtext\n!");
        assert_eq!(std::fs::read(&f).unwrap(), binary, "the old path must be untouched");
    }

    #[test]
    fn doc_concurrent_flushes_do_not_interleave() {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        init();
        let f = dir().join("race-flush.md");
        std::fs::write(&f, "# old\n").unwrap();
        doc_open("flush-race-a", Some(&f));
        doc_open("flush-race-b", Some(&f));
        doc_delta_ok("flush-race-a", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "A" }]), 7);
        doc_delta_ok("flush-race-b", 0, serde_json::json!([{ "from": 0, "to": 0, "insert": "B" }]), 7);
        let a = serde_json::json!({ "client": "flush-race-a" }).to_string();
        let b = serde_json::json!({ "client": "flush-race-b" }).to_string();
        std::thread::scope(|scope| {
            let ha = scope.spawn(|| call("POST", "/api/doc/flush", &JSON, &a));
            let hb = scope.spawn(|| call("POST", "/api/doc/flush", &JSON, &b));
            let sa = ha.join().unwrap();
            let sb = hb.join().unwrap();
            assert_eq!((sa.0, sb.0), (200, 200), "{sa:?} {sb:?}");
        });
        let final_text = std::fs::read_to_string(&f).unwrap();
        assert!(final_text == "A# old\n" || final_text == "B# old\n", "{final_text:?}");
        // the backup holds the previous bytes
        let backups = dir().join(".sturdy-editor-backups");
        let found = std::fs::read_dir(&backups)
            .unwrap()
            .filter_map(|e| std::fs::read_to_string(e.ok()?.path()).ok())
            .any(|t| t == "# old\n" || t == "A# old\n" || t == "B# old\n");
        assert!(found, "no backup holds the previous bytes");
    }
}
