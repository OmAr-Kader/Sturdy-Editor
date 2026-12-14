//! Per-tab document sessions: the helper keeps a live ropey mirror of each open document,
//! maintained by small per-keystroke deltas, with an append-only journal on disk as the
//! durability point. The real file is only ever written by /api/doc/flush (the save safety
//! chain); suspending a tab only appends a snapshot line here.
//!
//! Journal (`~/.sturdy-editor-drafts/<fnv1a(client + path)>.journal`, JSON lines):
//!   header  { v, client, path?, base_mtime, base_bytes, crlf }
//!   entry   { rev, edits }                 one per acked delta (fsynced before the ack)
//!   marker  { flush, rev, mtime, bytes }   written when a flush has put the mirror on disk
//!   snap    { snap, rev, text }            the whole cached version, written on tab
//!                                          suspension; also rotates the entries away
//!
//! Recovery at /api/doc/open picks the best base (the file when it still matches the last
//! flush marker, otherwise the newest snapshot — the "cached whole version") and replays the
//! entries after it. When the file changed on disk and no snapshot exists, the file wins and
//! the entries are dropped: offsets from foreign content are never spliced anywhere.

use crate::paths;
use ropey::Rope;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// The only open limit: above it the helper refuses to open the file ("can't open", never
/// "opens degraded"). Below it every feature stays on.
pub const OPEN_LIMIT: u64 = 256 * 1024 * 1024;
/// Live in-memory sessions (LRU-evicted beyond this; the journals on disk are unaffected).
const SESSION_CAP: usize = 8;
/// A closed tab's client id never comes back, so its journal is removed by age at open time.
/// (Sturdy Editor.app also clears the tab's storage when the tab is closed.)
const JOURNAL_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);
const JOURNAL_V: u32 = 1;

/// One sparse change, exactly as CM6's `iterChanges` produces it: UTF-16 offsets into the
/// mirror at `rev`. Ascending and non-overlapping within one delta.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Edit {
    pub from: usize,
    pub to: usize,
    pub insert: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct JHeader {
    v: u32,
    client: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    base_mtime: String,
    #[serde(default)]
    base_bytes: u64,
    #[serde(default)]
    crlf: bool,
}

#[derive(Serialize, Deserialize, Clone)]
struct JEntry {
    rev: u64,
    edits: Vec<Edit>,
}

#[derive(Serialize, Deserialize, Clone)]
struct JMarker {
    flush: bool,
    rev: u64,
    mtime: String,
    bytes: u64,
}

#[derive(Serialize, Deserialize, Clone)]
struct JSnap {
    snap: bool,
    rev: u64,
    text: String,
}

pub struct SessionState {
    /// The file this session is linked to (None = an unlinked draft). Re-keyed by Save As.
    pub path: Option<PathBuf>,
    pub journal: PathBuf,
    pub rev: u64,
    /// The rev whose bytes are on disk (last flush, or 0). Kept for the journal's flush markers.
    pub flushed_rev: u64,
    pub rope: Rope,
    /// The flushed baseline: what the last flush wrote (the file as it was opened, or the mirror
    /// at the last flush). Dirty is content-compared against this, exactly like the page's old
    /// "differs from the baseline" check — undoing back to the original clears it.
    pub baseline_rope: Rope,
    pub crlf: bool,
    /// mtime/size of the file the flushed base was written from (updated at flush).
    pub base_mtime: String,
    pub base_bytes: u64,
    /// The file on disk no longer matches `base_mtime`/`base_bytes`: the mirror was recovered
    /// from the cached whole version, and the next flush follows today's save semantics
    /// (backup, then overwrite).
    pub base_stale: bool,
}

impl SessionState {
    /// Content-compared, exactly like the page's old "differs from the baseline" check: undoing
    /// back to the original clears it, no matter how many revisions it took to get there.
    /// `base_stale` (the file changed externally) is deliberately NOT part of this: if the
    /// mirror's content equals the file's content, saving would change nothing.
    pub fn dirty(&self) -> bool {
        self.rope != self.baseline_rope
    }
}

pub struct DocSession {
    pub client: String,
    pub lock: tokio::sync::Mutex<SessionState>,
}

/* ---------- session map (LRU) ---------- */

#[derive(Default)]
pub struct SessionMap {
    map: HashMap<String, (Arc<DocSession>, u64)>,
    tick: u64,
}

impl SessionMap {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&mut self, client: &str) -> Option<Arc<DocSession>> {
        self.tick += 1;
        let t = self.tick;
        self.map.get_mut(client).map(|e| {
            e.1 = t;
            e.0.clone()
        })
    }

    pub fn put(&mut self, s: Arc<DocSession>) {
        self.tick += 1;
        let t = self.tick;
        self.map.insert(s.client.clone(), (s, t));
        while self.map.len() > SESSION_CAP {
            let Some(oldest) = self.map.iter().min_by_key(|(_, (_, t))| *t).map(|(k, _)| k.clone()) else {
                break;
            };
            self.map.remove(&oldest);
        }
    }

    pub fn remove(&mut self, client: &str) -> Option<Arc<DocSession>> {
        self.map.remove(client).map(|(s, _)| s)
    }
}

/* ---------- text normalization (must match the page's editor exactly) ---------- */

/// What the page does to incoming text: strip one leading BOM, then CRLF (and any leftover
/// lone CR — CM6 normalizes those too) become LF. A BOM is never re-added; flush re-applies
/// CRLF from the session flag instead.
pub fn normalize_text(s: &str) -> String {
    let s = s.strip_prefix('\u{feff}').unwrap_or(s);
    if !s.contains('\r') {
        return s.to_string();
    }
    s.replace("\r\n", "\n").replace('\r', "\n")
}

/* ---------- edit application ---------- */

/// Applies `edits` (ascending, non-overlapping, UTF-16 offsets into the rope as it is now).
/// Applied back-to-front so no splice can shift a later position. Returns false, with the
/// rope untouched, when the list is not well formed — the caller answers `resync`.
pub fn apply_edits(rope: &mut Rope, edits: &[Edit]) -> bool {
    let len16 = rope.len_utf16_cu();
    let mut prev_to = 0usize;
    for e in edits {
        if e.from > e.to || e.to > len16 || e.from < prev_to {
            return false;
        }
        prev_to = e.to;
    }
    for e in edits.iter().rev() {
        let from = rope.utf16_cu_to_char(e.from);
        let to = rope.utf16_cu_to_char(e.to);
        if e.insert.is_empty() {
            if from != to {
                rope.remove(from..to);
            }
        } else if from == to {
            rope.insert(from, &e.insert);
        } else {
            rope.remove(from..to);
            rope.insert(from, &e.insert);
        }
    }
    true
}

/* ---------- journal files ---------- */

pub fn drafts_dir() -> PathBuf {
    paths::home_dir().join(".sturdy-editor-drafts")
}

pub fn journal_path(client: &str, path: Option<&Path>) -> PathBuf {
    let mut key = String::with_capacity(client.len() + 64);
    key.push_str(client);
    key.push('\u{0}');
    if let Some(p) = path {
        key.push_str(&p.to_string_lossy());
    }
    drafts_dir().join(format!("{}.journal", crate::api::fnv1a_hex(&key)))
}

fn append_line(path: &Path, v: &impl Serialize) -> std::io::Result<()> {
    let mut line = serde_json::to_string(v).map_err(std::io::Error::other)?;
    line.push('\n');
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    f.write_all(line.as_bytes())?;
    f.sync_all()
}

/// Rewrites the journal to `header + marker? + snap` (entries folded into the snapshot), via
/// temp file + rename so a crash can never leave a half-rotated journal behind.
fn rotate_journal(path: &Path, header: &JHeader, marker: Option<&JMarker>, snap: &JSnap) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("journal.tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        write_line(&mut f, header)?;
        if let Some(m) = marker {
            write_line(&mut f, m)?;
        }
        write_line(&mut f, snap)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

fn write_line(f: &mut std::fs::File, v: &impl Serialize) -> std::io::Result<()> {
    let mut line = serde_json::to_string(v).map_err(std::io::Error::other)?;
    line.push('\n');
    f.write_all(line.as_bytes())
}

struct Journal {
    header: JHeader,
    marker: Option<(usize, JMarker)>,
    snap: Option<(usize, JSnap)>,
    entries: Vec<(usize, JEntry)>,
}

/// Reads and classifies the journal lines. `None` when there is no journal, or its header is
/// missing/torn/for another client — both mean "start fresh". A torn last line (crash during
/// an append) is skipped: everything before it was fsynced and acked.
fn read_journal(path: &Path, client: &str) -> Option<Journal> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty());
    let (_, first) = lines.next()?;
    let header: JHeader = serde_json::from_str(first).ok()?;
    if header.v != JOURNAL_V || header.client != client {
        return None;
    }
    let mut j = Journal { header, marker: None, snap: None, entries: vec![] };
    for (idx, line) in lines {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if v.get("flush").is_some() {
            if let Ok(m) = serde_json::from_value(v) {
                j.marker = Some((idx, m));
            }
        } else if v.get("snap").is_some() {
            if let Ok(s) = serde_json::from_value(v) {
                j.snap = Some((idx, s));
            }
        } else if v.get("rev").is_some() {
            if let Ok(e) = serde_json::from_value(v) {
                j.entries.push((idx, e));
            }
        }
    }
    Some(j)
}

/* ---------- recovery ---------- */

pub struct Recovered {
    pub rope: Rope,
    pub rev: u64,
    pub flushed_rev: u64,
    pub crlf: bool,
    pub base_stale: bool,
    /// Unflushed content was recovered from the journal.
    pub resumed: bool,
}

/// The file the session is linked to: (mtime tag, size, LF-normalized rope, crlf flag).
pub type FileBase = (String, u64, Rope, bool);

fn fresh(file: &Option<FileBase>) -> Recovered {
    match file {
        Some((_, _, rope, crlf)) => Recovered {
            rope: rope.clone(),
            rev: 0,
            flushed_rev: 0,
            crlf: *crlf,
            base_stale: false,
            resumed: false,
        },
        None => Recovered {
            rope: Rope::new(),
            rev: 0,
            flushed_rev: 0,
            crlf: false,
            base_stale: false,
            resumed: false,
        },
    }
}

/// Decides what the mirror is at open time. See the module comment for the conflict rules.
pub fn recover(client: &str, path: Option<&Path>, file: Option<FileBase>) -> Recovered {
    let jp = journal_path(client, path);
    let Some(j) = read_journal(&jp, client) else {
        return fresh(&file);
    };

    // Does the file on disk still match what the mirror's flushed base was written from?
    let file_matches = match (&file, &j.marker) {
        (Some((m, b, _, _)), Some((_, mk))) => *m == mk.mtime && *b == mk.bytes,
        (Some((m, b, _, _)), None) => *m == j.header.base_mtime && *b == j.header.base_bytes,
        (None, _) => false,
    };

    // Candidate bases, best rev wins (a tie prefers the snapshot: it is self-contained).
    let file_cand = file.as_ref().filter(|_| file_matches).map(|(m, b, rope, _)| {
        (rope.clone(), j.marker.as_ref().map(|(_, mk)| mk.rev).unwrap_or(0), 0usize, m.clone(), *b)
    });
    let snap_cand = j.snap.as_ref().map(|(idx, s)| (Rope::from_str(&s.text), s.rev, *idx, String::new(), 0u64));
    let empty_cand = path.is_none().then(|| (Rope::new(), 0u64, 0usize, String::new(), 0u64));

    let mut best = file_cand;
    let mut used_snap = false;
    if let Some(s) = snap_cand {
        if best.as_ref().map(|(_, br, _, _, _)| s.1 >= *br).unwrap_or(true) {
            best = Some(s);
            used_snap = true;
        }
    }
    if best.is_none() {
        best = empty_cand;
    }

    let Some((mut rope, mut rev, base_idx, _, _)) = best else {
        // The file changed under an unflushed journal and there is no cached whole version to
        // fall back on: the file wins and the entries are dropped.
        let _ = std::fs::remove_file(&jp);
        return fresh(&file);
    };

    let mut applied = 0usize;
    for (idx, e) in &j.entries {
        if *idx <= base_idx || e.rev <= rev {
            continue;
        }
        if !apply_edits(&mut rope, &e.edits) {
            // Corrupt journal: start over from the file rather than a half-built mirror.
            let _ = std::fs::remove_file(&jp);
            return fresh(&file);
        }
        rev = e.rev;
        applied += 1;
    }

    // The rev the file on disk corresponds to (last flush, or the untouched file at open).
    let file_rev = j.marker.as_ref().map(|(_, m)| m.rev).unwrap_or(0);
    // The chosen base was a snapshot holding edits the file never saw (tab suspended while dirty).
    let snap_ahead = used_snap && rev > file_rev;
    // Clean = the mirror is exactly the file on disk (or an empty unlinked draft): the journal
    // holds nothing worth keeping and is cleared.
    let clean = applied == 0
        && (if path.is_none() { rope.len_chars() == 0 } else { file_matches && rev == file_rev });
    if clean {
        // Nothing beyond the file: the cache is spent, clear it.
        let _ = std::fs::remove_file(&jp);
        return fresh(&file);
    }

    let base_stale = path.is_some() && !file_matches;
    Recovered {
        crlf: if file_matches { file.as_ref().map(|(_, _, _, c)| *c).unwrap_or(false) } else { j.header.crlf },
        rope,
        rev,
        flushed_rev: file_rev,
        base_stale,
        resumed: applied > 0 || base_stale || snap_ahead,
    }
}

/// Serializes the mirror exactly like the page's `withEol`: LF text, with CRLF re-applied when
/// the session's file used Windows line endings. A BOM is never re-added.
pub fn rope_to_bytes(rope: &Rope, crlf: bool) -> Vec<u8> {
    if !crlf {
        let mut out = Vec::with_capacity(rope.len_bytes());
        for chunk in rope.chunks() {
            out.extend_from_slice(chunk.as_bytes());
        }
        return out;
    }
    let mut out = Vec::with_capacity(rope.len_bytes() + rope.len_lines());
    for chunk in rope.chunks() {
        let bytes = chunk.as_bytes();
        let mut start = 0usize;
        for (i, b) in bytes.iter().enumerate() {
            if *b == b'\n' {
                out.extend_from_slice(&bytes[start..i]);
                out.extend_from_slice(b"\r\n");
                start = i + 1;
            }
        }
        out.extend_from_slice(&bytes[start..]);
    }
    out
}

/* ---------- rope views: stats, render window, diff ---------- */

/// (words, UTF-16 chars, lines) counted exactly like api::text_stats, but from the mirror.
pub fn rope_stats(rope: &Rope) -> (usize, usize, usize) {
    let mut words = 0usize;
    let mut in_word = false;
    for chunk in rope.chunks() {
        for c in chunk.chars() {
            if c.is_whitespace() {
                in_word = false;
            } else if !in_word {
                in_word = true;
                words += 1;
            }
        }
    }
    let chars = rope.len_utf16_cu();
    let lines = if rope.len_chars() == 0 { 0 } else { rope.len_lines() };
    (words, chars, lines)
}

/// Documents up to this size render whole; larger ones render a window around the caret.
pub const RENDER_WHOLE: usize = 256 * 1024;
/// Half the render window for large documents (cut at the nearest blank lines).
pub const RENDER_WINDOW: usize = 128 * 1024;

/// Cuts a window around `around_utf16` for rendering: the blank-line boundaries nearest
/// ±RENDER_WINDOW. Returns (start char, end char, cut at top, cut at bottom).
pub fn render_window(rope: &Rope, around_utf16: usize) -> (usize, usize, bool, bool) {
    let len = rope.len_bytes();
    if len <= RENDER_WHOLE {
        return (0, rope.len_chars(), false, false);
    }
    let around_char = rope.utf16_cu_to_char(around_utf16.min(rope.len_utf16_cu()));
    let around_byte = rope.char_to_byte(around_char);
    let lo = snap_blank_before(rope, around_byte.saturating_sub(RENDER_WINDOW));
    let hi = snap_blank_after(rope, (around_byte + RENDER_WINDOW).min(len));
    let cut_top = lo > 0;
    let cut_bottom = hi < len;
    (rope.byte_to_char(lo), rope.byte_to_char(hi), cut_top, cut_bottom)
}

/// The latest position <= `pos` that sits between the two newlines of a blank line.
fn snap_blank_before(rope: &Rope, pos: usize) -> usize {
    let mut i = pos.min(rope.len_bytes());
    while i >= 2 {
        if rope.byte(i - 1) == b'\n' && rope.byte(i - 2) == b'\n' {
            return i;
        }
        i -= 1;
    }
    0
}

/// The earliest position >= `pos` that sits between the two newlines of a blank line.
fn snap_blank_after(rope: &Rope, pos: usize) -> usize {
    let len = rope.len_bytes();
    let mut i = pos;
    while i + 1 < len {
        if rope.byte(i) == b'\n' && rope.byte(i + 1) == b'\n' {
            return i + 1;
        }
        i += 1;
    }
    len
}

/* ---------- diff: mirror vs flushed baseline, CM6 Change format ---------- */

/// One change in the format @codemirror/merge's `createCompareView({ changes })` expects:
/// A = the flushed baseline, B = the mirror; UTF-16 offsets.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CmChange {
    pub from_a: usize,
    pub to_a: usize,
    pub from_b: usize,
    pub to_b: usize,
}

/// UTF-16 start offset of every line (indices 0..=len_lines).
struct LineIndex {
    starts: Vec<usize>,
}

impl LineIndex {
    fn build(rope: &Rope) -> LineIndex {
        let n = rope.len_lines();
        let mut starts = Vec::with_capacity(n + 1);
        let mut u16 = 0usize;
        for i in 0..n {
            starts.push(u16);
            u16 += rope.line(i).len_utf16_cu();
        }
        starts.push(u16);
        LineIndex { starts }
    }
}

fn line_eq(a: &Rope, i: usize, b: &Rope, j: usize) -> bool {
    a.line(i).bytes().eq(b.line(j).bytes())
}

/// One level of patience diffing: trim the common prefix/suffix lines, anchor on lines that
/// are unique in both middles (longest increasing subsequence), and emit one replace change
/// per gap between anchors. Replaying the changes onto A always yields B; quality is coarse
/// only between anchors that share no unique line.
pub fn diff_ropes(a: &Rope, b: &Rope) -> Vec<CmChange> {
    let ta = LineIndex::build(a);
    let tb = LineIndex::build(b);
    let (na, nb) = (a.len_lines(), b.len_lines());

    let mut lo = 0usize;
    while lo < na && lo < nb && line_eq(a, lo, b, lo) {
        lo += 1;
    }
    let (mut ha, mut hb) = (na, nb);
    while ha > lo && hb > lo && line_eq(a, ha - 1, b, hb - 1) {
        ha -= 1;
        hb -= 1;
    }
    if lo == ha && lo == hb {
        return vec![];
    }

    // Lines that appear exactly once in both middles become anchors.
    let mid_a: Vec<String> = (lo..ha).map(|i| a.line(i).to_string()).collect();
    let mid_b: Vec<String> = (lo..hb).map(|i| b.line(i).to_string()).collect();
    let mut counts: HashMap<&str, (u32, u32)> = HashMap::new();
    for l in &mid_a {
        counts.entry(l.as_str()).or_insert((0, 0)).0 += 1;
    }
    for l in &mid_b {
        counts.entry(l.as_str()).or_insert((0, 0)).1 += 1;
    }
    let mut uniq_b: HashMap<&str, usize> = HashMap::new();
    for (j, l) in mid_b.iter().enumerate() {
        if counts[l.as_str()] == (1, 1) {
            uniq_b.insert(l.as_str(), j);
        }
    }
    let pairs: Vec<(usize, usize)> = mid_a
        .iter()
        .enumerate()
        .filter_map(|(i, l)| uniq_b.get(l.as_str()).map(|j| (lo + i, lo + j)))
        .collect();

    // Longest increasing subsequence of the anchors' B positions (patience sorting).
    let mut pile_of: Vec<usize> = Vec::with_capacity(pairs.len());
    let mut tops: Vec<usize> = Vec::new();
    for k in 0..pairs.len() {
        let j = pairs[k].1;
        let p = tops.partition_point(|&t| pairs[t].1 < j);
        if p == tops.len() {
            tops.push(k);
        } else {
            tops[p] = k;
        }
        pile_of.push(p);
    }
    let mut lis: Vec<usize> = Vec::with_capacity(tops.len());
    let mut want = tops.len();
    for k in (0..pairs.len()).rev() {
        if want == 0 {
            break;
        }
        if pile_of[k] == want - 1 {
            lis.push(k);
            want -= 1;
        }
    }
    lis.reverse();

    // One replace change per gap between anchors.
    let mut out: Vec<CmChange> = Vec::new();
    let mut ai = lo;
    let mut bi = lo;
    for &k in &lis {
        let (pa, pb) = pairs[k];
        if ai < pa || bi < pb {
            out.push(CmChange {
                from_a: ta.starts[ai],
                to_a: ta.starts[pa],
                from_b: tb.starts[bi],
                to_b: tb.starts[pb],
            });
        }
        ai = pa + 1;
        bi = pb + 1;
    }
    if ai < ha || bi < hb {
        out.push(CmChange {
            from_a: ta.starts[ai],
            to_a: ta.starts[ha],
            from_b: tb.starts[bi],
            to_b: tb.starts[hb],
        });
    }
    out
}

/// Appends one delta entry and fsyncs it — the durability point. Only called after the edits
/// validated against the mirror, so a journal write failure is the only error left. The
/// header (created with the first entry) records the file state the entries build on, so a
/// never-flushed journal still recovers while the file is unchanged.
pub fn journal_entry(
    journal: &Path,
    client: &str,
    path: Option<&Path>,
    rev: u64,
    edits: &[Edit],
    base_mtime: &str,
    base_bytes: u64,
    crlf: bool,
) -> std::io::Result<()> {
    if !journal.exists() {
        if let Some(dir) = journal.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let header = JHeader {
            v: JOURNAL_V,
            client: client.to_string(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
            base_mtime: base_mtime.to_string(),
            base_bytes,
            crlf,
        };
        append_line(journal, &header)?;
    }
    append_line(journal, &JEntry { rev, edits: edits.to_vec() })
}

/// Rewrites the journal to header + last flush marker + a snapshot of the whole mirror (the
/// "cached whole version"). Called when a tab is suspended: it bounds the journal and keeps
/// the draft recoverable even if the file later changes on disk.
pub fn journal_snapshot(
    journal: &Path,
    client: &str,
    path: Option<&Path>,
    rev: u64,
    rope: &Rope,
    crlf: bool,
    base_mtime: &str,
    base_bytes: u64,
) -> std::io::Result<()> {
    let j = read_journal(journal, client);
    let header = match &j {
        Some(old) => old.header.clone(),
        None => JHeader {
            v: JOURNAL_V,
            client: client.to_string(),
            path: path.map(|p| p.to_string_lossy().into_owned()),
            base_mtime: base_mtime.to_string(),
            base_bytes,
            crlf,
        },
    };
    let marker = j.as_ref().and_then(|old| old.marker.as_ref().map(|(_, m)| m.clone()));
    let snap = JSnap { snap: true, rev, text: rope.to_string() };
    rotate_journal(journal, &header, marker.as_ref(), &snap)
}

/// Rewrites the journal to header + flush marker after a successful flush.
pub fn journal_flush_marker(journal: &Path, client: &str, path: Option<&Path>, rev: u64, mtime: &str, bytes: u64, crlf: bool) -> std::io::Result<()> {
    let header = JHeader {
        v: JOURNAL_V,
        client: client.to_string(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        base_mtime: mtime.to_string(),
        base_bytes: bytes,
        crlf,
    };
    let marker = JMarker { flush: true, rev, mtime: mtime.to_string(), bytes };
    // header + marker only: rotation keeps journals bounded.
    let tmp = journal.with_extension("journal.tmp");
    if let Some(dir) = journal.parent() {
        std::fs::create_dir_all(dir)?;
    }
    {
        let mut f = std::fs::File::create(&tmp)?;
        write_line(&mut f, &header)?;
        write_line(&mut f, &marker)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, journal)
}

/// Removes journals whose client has not been seen for a month (a closed tab's client id never
/// comes back). Cheap directory scan, run at open time.
pub fn gc_journals(keep: &Path) {
    let Ok(rd) = std::fs::read_dir(drafts_dir()) else { return };
    let cutoff = SystemTime::now().checked_sub(JOURNAL_MAX_AGE).unwrap_or(SystemTime::UNIX_EPOCH);
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("journal") {
            continue;
        }
        if p == keep {
            continue;
        }
        if let Ok(m) = e.metadata() {
            if m.modified().map(|t| t < cutoff).unwrap_or(false) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}
