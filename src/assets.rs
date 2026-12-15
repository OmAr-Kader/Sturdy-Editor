//! The editor UI (static/) is compiled into the binary in release builds; debug builds read it
//! from disk so front-end edits show up on reload.
use axum::body::Body;
use axum::http::{header, Method, StatusCode};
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

pub fn serve(method: &Method, raw_path: &str) -> Response {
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
        Some(f) => (
            [
                (header::CONTENT_TYPE, if p == "favicon.png" || p.ends_with(".png") { "image/png" } else { mime(p) }),
                // `no-store` makes Chrome drop the tab icon on reload; icons may be cached briefly
                (header::CACHE_CONTROL, if is_img { "public, max-age=60" } else { "no-store" }),
            ],
            // Release builds embed the files in the binary: send them straight from there, no per-request copy.
            match f.data {
                Cow::Borrowed(b) => Body::from(b),
                Cow::Owned(v) => Body::from(v),
            },
        )
            .into_response(),
        None => plain(StatusCode::NOT_FOUND, "Not found"),
    }
}
