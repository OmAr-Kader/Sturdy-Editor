//! `GET /media/<absolute path>` - serves images, GIFs and videos that a document references,
//! so the preview (and a new browser tab opened from it) can show them from their real location.
//!
//! Policy: only known media extensions (any folder the OS user can read, so documents can point at
//! screenshots anywhere); same host check as the API; cross-site requests are refused. Responses carry a sandboxing CSP so an SVG opened in its own tab cannot run
//! script against this origin. Supports `Range`: Apple requires byte-range support for Safari/iOS media playback
//! (Safari Web Content Guide, "Creating Video" > "Configuring Your Server"), and the MIME types below follow its Table 10-1.
use crate::paths;
use crate::AppState;
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use percent_encoding::percent_decode_str;
use std::io::SeekFrom;
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Largest slice sent per response. Browsers keep asking with further Range requests, so a small
/// slice only costs a few more local round trips, while every slice is held in memory (here and in
/// the app) until it has been delivered.
const CHUNK: u64 = 2 * 1024 * 1024;
/// Largest file sent whole when the client sent no Range header.
const WHOLE: u64 = 32 * 1024 * 1024;

fn mime(p: &Path) -> Option<&'static str> {
    let ext = p.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        // Safari 17+ decodes HEIC/HEIF and JPEG XL natively (WWDC23 "Explore media formats for the web")
        "heic" => "image/heic",
        "heif" => "image/heif",
        "jxl" => "image/jxl",
        "apng" => "image/apng",
        "tif" | "tiff" => "image/tiff",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        // MIME types Apple lists for Safari (Safari Web Content Guide, "Creating Video", Table 10-1)
        "m4v" => "video/x-m4v",
        "3gp" => "video/3gpp",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" | "ogg" => "video/ogg",
        _ => return None,
    })
}

fn fail(status: StatusCode, msg: &'static str) -> Response {
    (status, [(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], msg).into_response()
}

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` -> inclusive (start, end). `None` = unsatisfiable.
fn parse_range(v: &str, len: u64) -> Option<(u64, u64)> {
    let spec = v.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.checked_sub(n.min(len))?, len.checked_sub(1)?)
    } else {
        let s: u64 = a.parse().ok()?;
        let e = if b.is_empty() { len.checked_sub(1)? } else { b.parse::<u64>().ok()?.min(len.checked_sub(1)?) };
        (s, e)
    };
    (start <= end && end < len).then_some((start, end))
}

pub async fn serve(State(st): State<Arc<AppState>>, req: Request) -> Response {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    let h = req.headers();
    if !crate::api::host_ok(h) {
        return fail(StatusCode::FORBIDDEN, "Bad host");
    }
    // Other websites must not be able to embed or probe local files.
    if h.get("sec-fetch-site").and_then(|v| v.to_str().ok()) == Some("cross-site") {
        return fail(StatusCode::FORBIDDEN, "Cross-site request");
    }
    let decoded = percent_decode_str(req.uri().path().strip_prefix("/media/").unwrap_or("")).decode_utf8_lossy().into_owned();
    if decoded.is_empty() || decoded.contains('\0') {
        return fail(StatusCode::BAD_REQUEST, "Missing path");
    }
    // `/media/Users/me/a.png` -> `/Users/me/a.png`; `/media/C:/Users/me/a.png` -> `C:/Users/me/a.png`
    let p = if decoded.as_bytes().get(1) == Some(&b':') { decoded } else { format!("/{decoded}") };
    let abs = paths::resolve(&st.root, &p);
    let Some(ctype) = mime(&abs) else {
        return fail(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Not a supported image or video type");
    };
    // Do not turn every failure into 404: on macOS a folder the app has no permission for (Desktop,
    // Documents, Downloads, external volumes) fails with PermissionDenied, and the UI must say so.
    let mut file = match tokio::fs::File::open(&abs).await {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return fail(
                StatusCode::FORBIDDEN,
                "The operating system blocked access. On macOS: System Settings > Privacy & Security > Files and Folders (or Full Disk Access), then allow Sturdy Editor",
            )
        }
        Err(_) => return fail(StatusCode::NOT_FOUND, "File not found"),
    };
    let len = match file.metadata().await {
        Ok(m) if m.is_file() => m.len(),
        _ => return fail(StatusCode::NOT_FOUND, "File not found"),
    };

    let range = h.get(header::RANGE).and_then(|v| v.to_str().ok()).map(|v| parse_range(v, len));
    let (status, start, end) = match range {
        Some(Some((s, e))) => (StatusCode::PARTIAL_CONTENT, s, e.min(s + CHUNK - 1)),
        Some(None) => {
            let mut r = fail(StatusCode::RANGE_NOT_SATISFIABLE, "Bad range");
            r.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{len}")).unwrap());
            return r;
        }
        // images/GIFs never send Range, so they must always get the whole file (a cut-off GIF will not display)
        None if len <= WHOLE || !ctype.starts_with("video/") => (StatusCode::OK, 0, len.saturating_sub(1)),
        None => (StatusCode::PARTIAL_CONTENT, 0, CHUNK - 1),
    };
    let n = if len == 0 { 0 } else { end - start + 1 };

    // Exact capacity: read_to_end on an empty Vec grows by doubling and briefly holds ~2x the file.
    let mut buf = Vec::with_capacity(if req.method() == Method::HEAD { 0 } else { n as usize });
    if !req.method().eq(&Method::HEAD) && n > 0 {
        if file.seek(SeekFrom::Start(start)).await.is_err() || file.take(n).read_to_end(&mut buf).await.is_err() {
            return fail(StatusCode::INTERNAL_SERVER_ERROR, "Read error");
        }
    }

    let mut r = (status, if req.method() == Method::HEAD { Vec::new() } else { buf }).into_response();
    let hd = r.headers_mut();
    hd.insert(header::CONTENT_TYPE, HeaderValue::from_static(ctype));
    hd.insert(header::CONTENT_LENGTH, HeaderValue::from(n));
    hd.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    hd.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    hd.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    // Only SVG can run script when opened in its own tab; keep the sandbox CSP off raster images and video.
    if ctype == "image/svg+xml" {
        hd.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"),
        );
    }
    if status == StatusCode::PARTIAL_CONTENT {
        hd.insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")).unwrap());
    }
    r
}
