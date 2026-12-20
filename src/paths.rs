//! Lexical path handling. Mirrors Node's `path.resolve`/`path.relative` semantics the original
//! server relied on: no symlink resolution, `..` collapsed textually, so a traversal like
//! `root/../etc/x` can never pass the "is inside root" test.
use std::path::{Component, Path, PathBuf};

pub const EXTS: [&str; 76] = [
    // Markdown / text
    "md", "markdown", "mdown", "txt",
    // Code files opened as editor-only (keep in step with CODE_EXTS in static/js/util.js)
    "py", "pyw", "c", "h", "go", "jsx", "tsx", "kt", "kts", "swift", "rs", "java", "dart", "js", "mjs", "cjs", "ts", "mts", "cts", "json", "jsonc", "yaml", "yml", "toml", "sh", "bash", "zsh", "sql", "css", "html", "htm", "xhtml", "xml", "svg", "diff", "patch", "log",
    "json5", "webmanifest", "scss", "sass", "less", "mdx", "cpp", "cc", "cxx", "hpp", "hh", "hxx", "plist", "xsd", "xsl", "xib", "storyboard", "php", "cs", "scala", "m", "mm", "command", "rb", "properties", "ini", "cfg", "lua", "pl", "pm", "ps1", "groovy", "gradle", "proto", "cmake",
];

pub fn has_allowed_ext(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

static HOME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Set once at start-up by the app (the real home folder), so nothing depends on the environment
/// an XPC service happens to be launched with.
pub fn set_home(p: PathBuf) {
    let _ = HOME.set(p);
}

pub fn home_dir() -> PathBuf {
    if let Some(h) = HOME.get() {
        return h.clone();
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// `~` and `~/x` -> home. Anything else is returned unchanged.
pub fn expand(p: &str) -> PathBuf {
    if p == "~" {
        return home_dir();
    }
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        return home_dir().join(rest);
    }
    PathBuf::from(p)
}

pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                // never climb above a root/prefix
                if !matches!(out.components().next_back(), None | Some(Component::RootDir) | Some(Component::Prefix(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve a client-supplied path against `root` (absolute paths stay absolute).
pub fn resolve(root: &Path, p: &str) -> PathBuf {
    normalize(&root.join(expand(p)))
}

pub fn in_root(root: &Path, abs: &Path) -> bool {
    abs.strip_prefix(root).map(|r| !r.as_os_str().is_empty()).unwrap_or(false)
}

/// Path as shown to / echoed back by the client: relative to root with `/` separators when
/// inside it, otherwise the absolute path (files chosen in the native dialog may live anywhere).
pub fn rel(root: &Path, abs: &Path) -> String {
    match abs.strip_prefix(root) {
        Ok(r) => r.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"),
        Err(_) => abs.to_string_lossy().into_owned(),
    }
}

pub fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}
