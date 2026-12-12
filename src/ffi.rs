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
        eprintln!("md-editor: root folder not found: {}", root.display());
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
    let app = crate::router(crate::make_state(root, extra, cfg.native_token));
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
        let body = serde_json::json!({ "path": f, "pos": 7, "anchor": 3 }).to_string();
        let (s, _, b) = call("POST", "/api/setcursor", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        let body = serde_json::json!({ "path": f }).to_string();
        let (s, _, b) = call("POST", "/api/getcursor", &JSON, &body);
        assert_eq!(s, 200, "{b}");
        assert!(b.contains("\"pos\":7") && b.contains("\"anchor\":3"), "{b}");
        // files the editor cannot open are not cached either
        let body = serde_json::json!({ "path": "/etc/hosts", "pos": 1 }).to_string();
        assert_eq!(call("POST", "/api/setcursor", &JSON, &body).0, 400);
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
}
