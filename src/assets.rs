//! The editor UI (static/) is compiled into the binary in release builds; debug builds read it
//! from disk so front-end edits show up on reload.
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use percent_encoding::percent_decode_str;
use rust_embed::RustEmbed;
use std::borrow::Cow;

#[derive(RustEmbed)]
#[folder = "static/"]
struct Assets;

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "txt" | "md" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "woff2" => "font/woff2",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn plain(status: StatusCode, msg: &'static str) -> Response {
    (status, [(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], msg).into_response()
}

/// Content tag for one embedded file. Same FNV-1a constants as `api::fnv1a_hex`, over bytes.
fn tag(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("\"{h:016x}\"")
}

/// ETag for a path. Cached in release builds (the embedded bytes cannot change while the app
/// runs); recomputed in debug builds, where rust-embed reads the file from disk on every request.
fn etag_for(path: &str, data: &[u8]) -> String {
    if cfg!(debug_assertions) {
        return tag(data);
    }
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut g = cache.lock().unwrap_or_else(|e| e.into_inner());
    g.entry(path.to_owned()).or_insert_with(|| tag(data)).clone()
}

pub fn serve(method: &Method, raw_path: &str, headers: &HeaderMap) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return plain(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let decoded = percent_decode_str(raw_path).decode_utf8_lossy();
    let p = decoded.trim_start_matches('/');
    let p = if p.is_empty() { "index.html" } else { p };
    if p.split('/').any(|s| s.is_empty() || s.starts_with('.')) {
        return plain(StatusCode::NOT_FOUND, "Not found");
    }
    // Browsers ask for /favicon.ico on their own (Safari, and Chrome on reload): answer with the PNG.
    let p = if p == "favicon.ico" && Assets::get("favicon.ico").is_none() { "favicon.png" } else { p };
    let is_img = p.ends_with(".png") || p.ends_with(".ico");
    match Assets::get(p) {
        Some(f) => {
            let etag = etag_for(p, &f.data);
            let cache = if cfg!(debug_assertions) {
                // Debug builds read static/ from disk: a cached copy would hide the edit.
                "no-store"
            } else if is_img {
                // `no-store` makes Chrome drop the tab icon on reload; icons may be cached briefly
                "public, max-age=60"
            } else {
                // Store, but revalidate: a new app build changes the ETag, so an update is never missed.
                "no-cache"
            };
            // Release builds only: a matching If-None-Match gets an empty 304 instead of the body.
            if !cfg!(debug_assertions) {
                let inm = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).unwrap_or("");
                if inm == etag || inm == "*" {
                    let mut out = HeaderMap::new();
                    out.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap_or_else(|_| HeaderValue::from_static("\"\"")));
                    out.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
                    return (StatusCode::NOT_MODIFIED, out).into_response();
                }
            }
            let mut out = HeaderMap::new();
            out.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(if p == "favicon.png" || p.ends_with(".png") { "image/png" } else { mime(p) }),
            );
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
            out.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap_or_else(|_| HeaderValue::from_static("\"\"")));
            (
                out,
                // Release builds embed the files in the binary: send them straight from there, no per-request copy.
                match f.data {
                    Cow::Borrowed(b) => Body::from(b),
                    Cow::Owned(v) => Body::from(v),
                },
            )
                .into_response()
        }
        None => plain(StatusCode::NOT_FOUND, "Not found"),
    }
}

