//! Locating a dropped file on disk (browsers never reveal a dropped file's path).
use crate::paths::{in_root, rel};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const MAX_FILE: u64 = 10 * 1024 * 1024;
const SKIP_DIRS: [&str; 10] = [
    "node_modules", "Library", "Pods", "DerivedData", "build", "dist", "target", "venv",
    "AppData", "$RECYCLE.BIN",
];
const SKIP_DIRS_EXTRA: [&str; 2] = ["System Volume Information", "Applications"];

pub fn lf(s: &str) -> String {
    s.strip_prefix('\u{feff}').unwrap_or(s).replace("\r\n", "\n")
}

/// macOS: Spotlight answers instantly from its index. `only_in_root` = false is used for external
/// drives (/Volumes), whose files live outside the root folder.
pub async fn spotlight(dir: &Path, name: &str, only_in_root: bool) -> Vec<PathBuf> {
    if !cfg!(target_os = "macos") {
        return vec![];
    }
    let root = dir;
    let run = tokio::process::Command::new("mdfind")
        .arg("-onlyin").arg(dir).arg("-name").arg(name).kill_on_drop(true).output();
    let Ok(Ok(o)) = tokio::time::timeout(Duration::from_millis(2500), run).await else { return vec![] };
    String::from_utf8_lossy(&o.stdout)
        .lines()
        .map(|l| PathBuf::from(l.trim()))
        .filter(|p| {
            p.file_name().map(|n| n.to_string_lossy().to_lowercase()) == Some(name.to_lowercase())
                && (!only_in_root || in_root(root, p))
        })
        .collect()
}

/// Time-boxed walk: the usual places first (Desktop, Documents, Downloads, iCloud Drive), then the rest.
fn walk(root: &Path, name: &str, budget: Duration) -> Vec<PathBuf> {
    let wanted = name.to_lowercase();
    let mut found = vec![];
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut stack = vec![root.to_path_buf()];
    for d in [
        root.join("Library").join("Mobile Documents").join("com~apple~CloudDocs"),
        root.join("Downloads"),
        root.join("Documents"),
        root.join("Desktop"),
    ] {
        if d.is_dir() {
            stack.push(d);
        }
    }
    let deadline = Instant::now() + budget;
    while let Some(dir) = stack.pop() {
        if Instant::now() >= deadline {
            break;
        }
        if !seen.insert(dir.clone()) {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let fname = ent.file_name().to_string_lossy().into_owned();
            if ft.is_dir() {
                if fname.starts_with('.') || SKIP_DIRS.contains(&fname.as_str()) || SKIP_DIRS_EXTRA.contains(&fname.as_str()) {
                    continue;
                }
                stack.push(ent.path());
            } else if ft.is_file() && fname.to_lowercase() == wanted {
                found.push(ent.path());
            }
        }
    }
    found
}

pub struct Matches {
    pub identical: Vec<String>,
    pub same_name: Vec<String>,
}

/// Blocking: classify candidates by content, falling back to a directory walk.
pub fn find(root: &Path, name: &str, want: &str, spot: Vec<PathBuf>) -> Matches {
    let mut m = Matches { identical: vec![], same_name: vec![] };
    // identical copies, newest first: when several exist the most recently modified wins
    let mut ident_times: Vec<(std::time::SystemTime, String)> = vec![];
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut consider = |m: &mut Matches, idt: &mut Vec<(std::time::SystemTime, String)>, list: Vec<PathBuf>| {
        for abs in list {
            if !seen.insert(abs.clone()) {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&abs) else { continue };
            let same = meta.len() <= MAX_FILE
                && std::fs::read(&abs).map(|b| lf(&String::from_utf8_lossy(&b)) == want).unwrap_or(false);
            let r = rel(root, &abs);
            if same {
                idt.push((meta.modified().unwrap_or(std::time::UNIX_EPOCH), r));
            } else {
                m.same_name.push(r)
            }
        }
    };
    consider(&mut m, &mut ident_times, spot);
    if ident_times.is_empty() {
        consider(&mut m, &mut ident_times, walk(root, name, Duration::from_millis(3500)));
    }
    ident_times.sort_by(|a, b| b.0.cmp(&a.0));
    m.identical = ident_times.into_iter().map(|(_, r)| r).collect();
    m
}
