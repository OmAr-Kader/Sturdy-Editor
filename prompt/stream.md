Plain description: edits become durable the moment they happen (no debounce timer between typing and durable storage), the web main thread never serializes or copies the whole document while typing, and files of any size keep every feature on. The 512 KB BIG_LIMIT stops being a feature cutoff. The Rust helper keeps a live mirror of each open document, maintained by small per-keystroke deltas, with an append-only journal on disk as the durability point; the real file is written by a flush that reuses today's save safety chain. Same look and features.

RULES
- Production app, be bold: no migration of old caches, drafts, journals, cursors, allow-lists or localStorage — the journal is new storage and old drafts are simply ignored. Rust and static/ ship together, so Rust-JS API changes are fine. Keep API_VERSION = 5 and the shape of the /api/hello response (Swift checks them); new routes are additive. Do not edit Swift; list Swift follow-ups at the end.
- Stability over scalability, but this task is the exception to "smallest change": it is a deliberate architecture change. Still: exactly ONE new dependency is allowed — ropey (the session mirror). No others. Keep classic scripts and their load order.
- Verification: cargo test must pass at the end of every phase, plus the tests listed per phase (ffi.rs tests are the pattern; they drive the router through md_request). No timing logs.
- Do all phases in order without stopping. Stop only if tests fail, or at the ASK-FIRST list. Per phase, report 3 lines and a short manual test checklist in chat, AND append the same report to prompt/report.md under a "## Stream Phase N" heading (append, do not rewrite the file).
- When showing code, show complete functions. Refer to code as file:function. Do not add docs that duplicate code.
- Byte-semantics invariant (must hold after every phase): a file opened, edited and flushed produces exactly the bytes today's path produces. Open normalizes exactly like files.js:lfText does today (strip a leading U+FEFF, CRLF -> LF) and remembers whether the file had CRLF; flush re-applies CRLF exactly like files.js:withEol does today; a BOM is never re-added (matches today). The crlf flag lives in the session, set at open from the file's bytes, cleared/set on saveas like files.js does today.
- DO NOT TOUCH: Export HTML (exportHtml, exportBodyHtml, EXPORT_CSS in files.js and api.rs) · media functions in preview.js (resolveMedia, enhanceMedia, markBad, toggleMedia) · theme logic · toolbar · cursor.js save/restore semantics (the cursor cache stays as is) · MDEditorHelper Swift and Sturdy Editor Swift.
- Compare invariant, must work after every phase: clicking #cmpLabel (compare.js:reloadBaseline) re-reads the file from disk, refreshes both panes, the "+N −M" label and the Unsaved chip, including on the worker path.
- Preview DOM contract (export and copy buttons depend on it): keep .codeblock/.codehead/.copy and .media with data-orig, data-kind, data-alt.
- No-server mode (page opened without the helper) keeps today's behavior: localStorage draft + download on save. The session pipeline only runs when serverRoot is set.

Background you can rely on (already true in the code):
- editor.js:documentEdited is the single pipeline for every document change (main editor and Compare both); its info.update.changes is a CM6 ChangeSet and info.documentLength is the post-change UTF-16 length.
- CM6 positions are UTF-16 code units. ropey has utf16_cu_to_char / char_to_utf16_cu for the boundary conversion.
- api.rs:save_impl already has the whole safety chain: per-path lock, text_problem re-check of the bytes on disk, backup to ~/.sturdy-editor-backups, in-place write, sync_all, read-back verify. The flush reuses it; do not duplicate it.
- api.rs:read_range already shows the chunked-read pattern (1 MiB, UTF-8-boundary-safe) that /api/doc/text follows.
- compare.js:onCompareEdit replays compare edits through the main editor's onChange, so Compare typing flows into the delta pipeline for free.
- app.js:mdEditorFlush is awaited by Sturdy Editor.app before suspending a tab (BrowserTab.swift:capture); it can stay synchronous (see Phase 2).
- The XPC hop (fetch -> LocalSchemeHandler -> md_request) already carries small POST bodies; deltas are tiny by design.

PROTOCOL (built across the phases; all routes go through the existing guard_mw):
  POST /api/doc/open     { client, path? }            -> { rev, bytes, crlf, mtime, max_line, readonly, reason, resumed }
  POST /api/doc/delta    { client, rev, edits, len }  -> { rev } | { resync: true }
  POST /api/doc/text     { client, offset, length }   -> { content, next, done }   (chunked read of the mirror, read_range shape)
  POST /api/doc/stats    { client }                   -> { words, chars, lines }
  POST /api/doc/dirty    { client }                   -> { dirty }
  POST /api/doc/render   { client, seq, around? }     -> { blocks: [{h, html}], windowed, more } | { stale: true }
  POST /api/doc/diff     { client }                   -> { changes: [[fromA,toA,fromB,toB], ...] }  (CM6 Change format, for createCompareView({ changes }))
  POST /api/doc/flush    { client }                   -> { ok, path, bytes, mtime }  (save_impl chain against the mirror)
  POST /api/doc/saveas   { client, path, overwrite }  -> { ok, path, bytes, mtime }  (re-keys the session to the new path)
  POST /api/doc/close    { client }                   -> { ok }
- client: a per-tab id the page generates once and keeps in localStorage (KEYS.client, per tab like the other keys). It identifies the session across reloads, tab suspension and helper restarts.
- edits: sparse change list [{ from, to, insert }] with UTF-16 offsets into the mirror at rev — produced from a CM6 ChangeSet with iterChanges (fromA/toA/inserted), NOT the changeset JSON encoding. Sequential transactions are composed in JS with ChangeSet.compose before conversion, so one request carries the burst.
- rev: the mirror revision the edits apply to; the helper rejects a stale rev with { resync: true } and the page reopens the session (the journal recovers the text, so resync loses nothing acked).
- len: post-change UTF-16 length, checked after applying; a mismatch is a resync, never a corrupted mirror.

JOURNAL (the durability point):
- ~/.sturdy-editor-drafts/<fnv1a(client + path)>.journal, JSON lines:
    header  { v:1, client, path?, base_mtime, base_bytes, crlf }
    entry   { rev, edits }
    marker  { flush, rev, mtime, bytes }
- Per delta: append the entry, file.sync_all(), then ack. One in-flight request at a time makes this a natural group commit.
- Recovery on /api/doc/open: if a journal exists for the client(+path), find the last flush marker; if the file's mtime+size match the marker, the mirror = file + entries after it (resumed: true); if the file changed externally, still resume from the entries but keep base_mtime stale so the next flush's re-check catches it (current behavior overwrites; see ASK-FIRST). An unlinked document (no path) is a session whose journal IS the draft.
- On flush: write through save_impl, then rewrite the journal to header + flush marker (rotation keeps journals bounded). On /api/doc/close with nothing since the marker: delete the journal.
- Evict sessions LRU beyond a small cap (like save_locks); the journal on disk is unaffected by eviction.

PHASE 1: RUST SESSIONS + JOURNAL (no page change)
src/docsession.rs (new), src/lib.rs (AppState.sessions + route wiring), src/api.rs (handlers)
- DocSession { client, path: Option<PathBuf>, rev, rope: ropey::Rope, flushed_rev, crlf, journal path, lock: tokio::sync::Mutex }. Apply/parse/journal on spawn_blocking (the runtime already caps blocking threads at 4).
- /api/doc/open: resolve path through the existing to_abs policy (path may be absent for an unlinked draft); read the file (refuse above OPEN_LIMIT, see Phase 5, with a clear error), normalize like lfText, set crlf from the raw bytes, build or resume the rope from the journal. max_line/readonly/reason computed like api.rs:file_meta.
- /api/doc/delta: rev check, utf16->char->byte conversion per edit, rope splice, len check, journal append + sync_all, ack the new rev. Any failure -> { resync: true }, mirror untouched.
- /api/doc/text: chunked read of the rope as UTF-8 bytes (read_range shape: 1 MiB, end on a char boundary).
- /api/doc/close.
- ffi.rs tests: open/delta/text roundtrip equals the page doc; journal recovery (open, deltas, drop the session via eviction/close, reopen -> resumed mirror identical); astral-plane edits (emoji, positions before and after a 4-byte char) land at the right offsets; stale rev -> resync and the mirror is unchanged; len mismatch -> resync; two clients on the same file are independent sessions; unlinked session survives reopen; CRLF file: open reports crlf, text is LF.
- cargo test passes.

PHASE 2: PAGE DELTA PIPELINE (typing is durable, no timer)
editor.js, app.js, link.js, util.js (KEYS.client)
- documentEdited: after the existing immediate-dirty logic, sendDelta(info.update.changes): compose into a pending ChangeSet (ChangeSet.compose), and if no request is in flight, convert with iterChanges to [{from,to,insert}] and POST /api/doc/delta with keepalive: true. Single in-flight; on ack, send the next pending burst if any. On { resync } or network error: mark the session dead; the next documentEdited or an idle retry reopens it (doc/open resumes from the journal, so nothing acked is lost).
- The session opens at: applyDocument (linked files, replacing the /api/read + readDocumentIncrementally body — the page still assembles the display text from chunked /api/doc/text exactly like bigfile.js:readDocumentIncrementally does today, including the busy/read-only/progress UX and the one loadDocument swap) and at first edit for an unlinked document (doc/open with no path).
- scheduleSave: in server mode it no longer writes KEYS.doc (the journal is the draft); it keeps only the tiny keys (name, link, dirty, docOf is replaced by the session). In no-server mode it is unchanged.
- app.js:bootApp: with serverRoot, the draft comes from doc/open + doc/text (the resumed journal), not KEYS.doc; restoreBigOriginal and the big-file draft special-casing are deleted (the journal handles any size). mdEditorFlush: fire the pending delta, fire /api/doc/flush (keepalive), save cursor/history as today, return true (the journal makes a killed flush harmless; flush is disk hygiene, not the durability point).
- mdEditorCanSuspend: always true in server mode (a dirty large file is recoverable from its journal).
- Manual checklist: type in a 500 KB file, kill the helper process mid-typing, reopen — text is current to the last acked keystroke; suspend/resume a tab with unsaved text; no-server mode still drafts to localStorage and downloads on save.

PHASE 3: SERVER-SIDE STATS, DIRTY, RENDER, DIFF (no whole-doc work on the main thread)
api.rs + editor.js + preview.js + compare.js
- /api/doc/stats: words/chars/lines from the rope (chars = UTF-16 count, like api.rs:text_stats). editor.js:updateStats posts { client } — no doc.toString(). Words still debounce ~1 s; chars/lines stay local (doc.length/doc.lines).
- /api/doc/dirty: dirty ⟺ rev != flushed_rev (O(1); matches today's "differs from the baseline" semantics, including the stale-baseline-after-external-edit behavior). scheduleDirtyCheck posts { client } — no getValue()/lfText comparison.
- /api/doc/render: render_blocks over a WINDOW of the rope when the doc is large (around = UTF-16 pos from the page; cut at blank-line boundaries nearest ±128 KB, render that slice, return windowed: true and more flags when cut). Small docs render whole, exactly like api.rs:render_markdown today (same block hashes, same .codeblock markup, same client/seq stale skipping — reuse the render_seq map). preview.js:renderPreview posts { client, seq, around: caret } and keeps applyPreviewBlocks patching unchanged; for windowed renders the pane shows the window with a quiet "…" edge. Debounce stays 70–300 ms.
- /api/doc/diff: compute the mirror-vs-flushed-baseline diff on a blocking thread (similar-style algorithm over ropey lines; no new crate), emit CM6 Change format. compare.js:mountCompare uses it for the initial diff above LARGE_DIFF instead of shipping both strings to the worker; below LARGE_DIFF the existing worker path may stay. ensureBaseline/readDisk read the session (the flushed baseline), so Compare never pulls the whole file into JS either. #cmpLabel reload (reloadBaseline) re-reads the file from disk into the session baseline and refreshes — invariant unchanged.
- ffi.rs tests: stats match text_stats on the same content; dirty flips on delta and clears on flush; render blocks for the same text hash identically to /api/render; a windowed render of a large doc contains the block holding `around` and both edge blocks; diff changes applied to A produce B (property: replay changes onto the baseline rope == mirror rope).
- Manual checklist: typing in Edit view with a 500 KB file triggers stats/dirty/render requests that carry no document text; preview still patches only changed blocks; Compare opens on a 5 MB file without freezing; #cmpLabel reload works small and large.

PHASE 4: SAVE VIA FLUSH (no whole-doc save body)
api.rs + files.js
- /api/doc/flush: takes the session lock, serializes the rope to bytes (CRLF re-applied per the session's crlf flag, exactly withEol), then runs the existing save_impl chain on those bytes (path lock, text_problem re-check of disk, backup, in-place write, sync_all, read-back verify) and rewrites the journal to a flush marker. /api/doc/saveas: same, to a new path (the picksave/picksave flow is unchanged), then re-key the session (path, crlf reset like files.js:saveAsServer does today).
- files.js:saveMd -> /api/doc/flush (writeLinked's outside-root askAllow retry is preserved: flush returns the same outside error shape); saveAsServer -> /api/doc/saveas. No getValue(), no withEol, no JSON body with content anywhere on the save path. The saving flag/open-token behavior from the earlier phases is kept.
- /api/save and /api/saveas (whole-content) stay registered but unused by the page this phase; removal is ASK-FIRST.
- ffi.rs tests: open -> edit -> flush gives byte-identical results to today's read -> save for LF and CRLF files (reuse the read_then_save_keeps_lf_and_crlf test shape against the session routes); flush on a file that became non-UTF-8 on disk is refused like save_impl; saveas re-keys (a later flush writes the new path); concurrent flushes of the same file do not interleave (reuse the concurrent_saves test shape).
- Manual checklist: ⌘S on a linked file, on an unlinked file (asks where), on a read-only file (refused, Save as… works); backup appears in ~/.sturdy-editor-backups; a 5 MB file saves without the page ever building the content string.

PHASE 5: BIG_LIMIT STOPS BEING A FEATURE CUTOFF
bigfile.js, files.js, editor.js, app.js, index.html (fence/segment buttons), api.rs
- OPEN_LIMIT replaces BIG_LIMIT as the only limit: refuse to open above it with a clear status message ("can't open", never "opens degraded"). 256 MB (memory: CM6 rope in the web process + helper rope + journal; "stability over scalability" says don't pretend a 2 GB log is editable). Everything below it gets every feature.
- Delete the bigMode feature gates: preview stays on (windowed since Phase 3), the fence tool stays on, Split/Preview buttons stay enabled, autosave draft is the journal (Phase 2), Compare is not destroyed on view change. What survives: the LONG_LINE (16 KB single line) no-language/no-wrapping rule (layout cost, unrelated to saving), the lean editor options at big sizes from the earlier enhancement (Phase 2 of that prompt), and the chunked open UX (busy flag, read-only during load, progress, one swap).
- setBigMode shrinks to setHugeMode(on) driven only by OPEN_LIMIT-adjacent memory concerns (or is deleted if nothing needs it); bigTextLength bookkeeping goes (stats are server-side).
- api.rs: /api/doc/open enforces OPEN_LIMIT; /api/read, /api/readrange, /api/filemeta keep MAX_FILE (they are transitional, see Phase 6).
- Manual checklist: a 1 MB Markdown file: preview on, fence tool on, Split works, typing is smooth, ⌘S works; a 10 MB file opens with the busy UX and every feature still on; a file over OPEN_LIMIT is refused with the message; a file with a 100 KB single line gets no language and no wrapping but keeps preview (windowed) and save.

PHASE 6: CLEANUP
- Delete now-dead page paths: the localStorage doc draft in server mode (KEYS.doc/docOf writes — keep the no-server fallback), restoreBigOriginal, bigTextLength, the bigMode gates listed in Phase 5, any getValue()-on-typing-path leftovers (grep for getValue/toString in the typing pipeline and remove what the phases made dead).
- Delete dead Rust if any (whole-content branches the page no longer calls — but keep /api/save, /api/saveas, /api/read, /api/readrange, /api/filemeta registered; their removal is ASK-FIRST, one release later).
- cargo test passes; the full DONE WHEN list below is verified and reported.

ASK-FIRST (do not start without my reply)
- F_FULLFSYNC instead of fsync for journal entries (needs libc as a direct dependency) — power-loss vs app-crash durability tradeoff.
- External file change detected at flush (mtime/size != last marker): current behavior overwrites (with backup); alternative is offering Compare's reload instead. Which one ships?
- Deleting /api/save, /api/saveas whole-content routes and the KEYS.doc no-server fallback (would make no-server mode download-only with no draft).
- Windowed preview window size (±128 KB proposed) and whether the "…" edges are acceptable UX or should be a toggle.

Swift follow-ups, list only: call a native-token /api/doc/flushall from ServerManager.stop() on app termination; consider surfacing "journal recovered N edits" in the tab restore UI; make the web view inspectable.

DONE WHEN: cargo test passes; a keystroke is on disk (journal, fsynced) within one request round-trip with no debounce timer in between; typing in a 500 KB Markdown file in Edit view triggers no request whose body contains document text except the delta edits themselves, and no getValue()/toString() on the main thread; a 10 MB open keeps the previous document until ready and then has preview, fence, Split and Compare all enabled; #cmpLabel reload still works on small and large files; open -> edit -> flush is byte-identical to today for LF and CRLF files; killing the helper mid-typing loses nothing that was acked.
