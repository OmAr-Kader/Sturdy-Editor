//! Sturdy Editor - in-process server core.
//!
//! Sturdy Editor.app talks to this code through an XPC service (`MDEditorHelper.xpc`). There is no
//! TCP port, no Unix socket and no child process: the axum `Router` is built once and each
//! request the app forwards is run through it directly (`tower::ServiceExt::oneshot`). The XPC
//! service links this crate as a static library and calls the C functions in [`ffi`].
//!
//! Safety: only `.md`/code/text files inside the root folder (plus files the user picked in the
//! native dialog or opened from Finder) can be read or written, and every request must carry the
//! page's own Host/Origin (`mdeditor://app`).
mod api;
mod assets;
pub mod docsession;
mod highlight;
#[allow(dead_code)]
mod logs;
pub mod ffi;
mod media;
mod paths;
mod resolve;

use axum::extract::{Request, State};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub struct AppState {
    pub root: PathBuf,
    /// Files the user explicitly chose in the OS dialog may live outside `root`; nothing else may.
    pub approved: Mutex<HashSet<PathBuf>>,
    /// More folders (e.g. /Volumes for external drives).
    pub extra_roots: Vec<PathBuf>,
    /// Last file handed over by Sturdy Editor.app (Finder: Open With / drop on the icon). Persisted.
    pub last_open: Mutex<Option<PathBuf>>,
    /// Last caret/selection per linked file (absolute path). Persisted, so a tab resumes where it was.
    pub cursors: Mutex<HashMap<String, api::CursorPos>>,
    /// Newest render sequence seen per page. An older render that arrives late is skipped.
    pub render_seq: Mutex<HashMap<String, u64>>,
    /// One asynchronous write lock per file path, so two Saves can never interleave.
    pub save_locks: Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>,
    /// Live document sessions (one per tab): a rope mirror + journal, keyed by client id.
    pub sessions: Mutex<docsession::SessionMap>,
    /// Secret the app presents when it reports the result of a native file dialog. Never sent to
    /// the web page. Empty = dialogs disabled.
    pub native_token: String,
    /// Global Exclude names from Settings: folders/files hidden from Folder Mode everywhere.
    pub excluded: Mutex<HashSet<String>>,
}

async fn fallback(State(_st): State<Arc<AppState>>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") {
        return api::not_found(&req);
    }
    assets::serve(req.method(), &path, req.headers())
}

pub fn router(st: Arc<AppState>) -> Router {
    let guarded = Router::new()
        .route("/api/ping", get(api::ping))
        .route("/api/stats", post(api::stats))
        .route("/api/render", post(api::render_markdown))
        .route("/api/export", post(api::export))
        .route("/api/resolve", post(api::resolve_file))
        .route("/api/pick", post(api::pick))
        .route("/api/picksave", post(api::pick_save))
        .route("/api/allow", post(api::allow))
        .route("/api/open", post(api::open_file))
        .route("/api/last", post(api::last_open))
        .route("/api/getcursor", post(api::get_cursor))
        .route("/api/setcursor", post(api::set_cursor))
        .route("/api/fileicon", post(api::file_icon))
        .route("/api/fileicons", post(api::file_icons))
        .route("/api/read", post(api::read))
        .route("/api/filemeta", post(api::file_meta))
        .route("/api/readrange", post(api::read_range))
        .route("/api/fileinfo", post(api::file_info))
        .route("/api/pathexists", post(api::path_exists))
        .route("/api/namecheck", post(api::name_check))
        .route("/api/reveal", post(api::reveal))
        .route("/api/link/open", post(api::link_open))
        .route("/api/ls", post(api::ls))
        .route("/api/exclude", post(api::set_excluded))
        .route("/api/project/open", post(api::project_open))
        .route("/api/rename", post(api::rename_path))
        .route("/api/trash", post(api::trash_path))
        .route("/api/hl/blocks", post(api::hl_blocks))
        .route("/api/save", post(api::save))
        .route("/api/saveas", post(api::save_as))
        .route("/api/doc/open", post(api::doc_open))
        .route("/api/doc/delta", post(api::doc_delta))
        .route("/api/doc/text", post(api::doc_text))
        .route("/api/doc/baseline", post(api::doc_baseline))
        .route("/api/doc/stats", post(api::doc_stats))
        .route("/api/doc/dirty", post(api::doc_dirty))
        .route("/api/doc/check", post(api::doc_check))
        .route("/api/doc/reload", post(api::doc_reload))
        .route("/api/doc/accept-disk", post(api::doc_accept_disk))
        .route("/api/doc/blank", post(api::doc_blank))
        .route("/api/doc/render", post(api::doc_render))
        .route("/api/doc/diff", post(api::doc_diff))
        .route("/api/doc/flush", post(api::doc_flush))
        .route("/api/doc/saveas", post(api::doc_saveas))
        .route("/api/doc/snapshot", post(api::doc_snapshot))
        .route("/api/doc/sethistory", post(api::doc_set_history))
        .route("/api/doc/close", post(api::doc_close))
        .route_layer(axum::middleware::from_fn(api::guard_mw));
    Router::new()
        .route("/api/hello", get(api::hello))
        .route("/media/{*p}", get(media::serve))
        .merge(guarded)
        .fallback(fallback)
        .method_not_allowed_fallback(fallback)
        .with_state(st)
}

/// Builds the shared state from the app's configuration.
pub(crate) fn make_state(
    root: PathBuf,
    extra_roots: Vec<PathBuf>,
    native_token: String,
    excluded_names: Vec<String>,
) -> Arc<AppState> {
    let excluded: HashSet<String> = excluded_names
        .into_iter()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty() && n != "." && n != ".." && !n.contains('/') && !n.contains('\\'))
        .collect();
    Arc::new(AppState {
        root,
        approved: Mutex::new(api::load_allowed()),
        extra_roots,
        last_open: Mutex::new(api::load_last()),
        cursors: Mutex::new(api::load_cursors()),
        render_seq: Mutex::new(HashMap::new()),
        save_locks: Mutex::new(HashMap::new()),
        sessions: Mutex::new(Default::default()),
        native_token,
        excluded: Mutex::new(excluded),
    })
}
