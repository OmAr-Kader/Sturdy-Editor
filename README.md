# Sturdy Editor

A native macOS Markdown and code editor built with SwiftUI, WebKit, Rust (axum), and CodeMirror 6.
It runs fully offline: editing, syntax highlighting, live preview, Compare, project tree, and file
access all stay on your Mac. The UI in `static/` is compiled into the Rust core in release builds.

## Installation (macOS)

1. Download the latest **Sturdy Editor `.dmg`** from [GitHub Releases](https://github.com/OmAr-Kader/Sturdy-Editor/releases/latest).
2. Open the downloaded DMG file.
3. Drag **Sturdy Editor.app** into the Applications folder.
4. Eject the mounted DMG and launch Sturdy Editor from Applications.

**Optional — macOS Security Approval**

Sturdy Editor is not signed or notarized, so macOS may block it on first launch:

1. Open **System Settings → Privacy & Security**.
2. Scroll down to the Security section.
3. Click **Open Anyway** next to Sturdy Editor, if shown.
4. Confirm to launch the application.

This approval is only needed on the first launch.

**Optional — File Access Permission**

If macOS keeps asking for permission to read files in folders such as Desktop, Documents, or Downloads, grant the app Full Disk Access once:

1. Open **System Settings → Privacy & Security → Full Disk Access**.
2. Click **+**.
3. In the file dialog, press **Cmd + Shift + G**, paste the path below, and press **Enter**:

   ```
   /Applications/Sturdy Editor.app/Contents/MacOS/Sturdy Editor
   ```

4. Select **Sturdy Editor** and click **Open**.
5. Make sure the toggle is on, then restart Sturdy Editor.

Then fully quit and reopen the app.

## Features

- **Markdown and code editing** — Markdown files get Edit, Split, Compare, and Preview views; code
  files open in a colored code editor with Edit and Compare.
- **CodeMirror 6 editor** — syntax highlighting, search, undo/redo, line numbers, spellcheck, macOS
  inline writing suggestions, and Markdown shortcuts (bold, italic, link, inline code, fences, lists).
- **Rust-rendered preview** — GFM tables, footnotes, strikethrough, task lists, fenced code blocks
  colored with TextMate grammars, log highlighting, and local images, GIFs, and videos.
- **Compare** — `@codemirror/merge` against the file on disk, with worker/helper diffs for large
  documents.
- **Project tree** — open files in new tabs, reveal in Finder, rename, and move to Trash.
- **Tabs** — per-tab drafts restored on relaunch; background tabs are suspended to keep memory low.
- **Large files** — up to 256 MB, with chunked reads, journaled drafts, windowed preview, and
  off-main-thread diffs.
- **Export** — standalone HTML with the same highlighting.
- **Native macOS integration** — open/save panels, drag & drop, Finder/Terminal open, and
  System/Dark/Light themes.

## How it works

<img src="Screenshots/Screenshot-1.gif" alt="1"/>

## Architecture

```
Sturdy Editor.app (SwiftUI + WebKit)
   │  page is loaded as mdeditor://app/ ; every request goes through a WKURLSchemeHandler
   ▼
XPC  (com.mdeditor.app.helper)
   ▼
MDEditorHelper.xpc  (Swift, tiny)
   │  C FFI: md_init / md_request / md_response_free   (MDEditorHelper/md_editor.h)
   ▼
libmd_editor.a  (Rust crate `sturdy-editor`, axum Router run in-process with tower `oneshot`)
```

- **No TCP port, no Unix socket, no child process.** The Rust core is a static library linked into
  `MDEditorHelper.xpc`, which is embedded in the app (`Contents/XPCServices/`). launchd starts it on the
  first request, keeps one instance per app, restarts it after a crash, and it ends with the app. After a
  restart the app re-sends the configuration (`start` is idempotent).
- A panic in Rust is caught at the FFI boundary and reported as an error code / HTTP 500; it never
  unwinds into Swift.
- The XPC service is private to the app, so no other process can reach the core. Requests are still
  checked: `Host` must be `app`, `Origin` (when present) must be `mdeditor://app`, and POSTs need
  `X-MD-Editor: 1` and a JSON body (the `/api/export` form is the one exception). The native-dialog
  routes (`/api/pick`, `/api/picksave`, `/api/project/open`) also require the app's private
  `X-MD-Native` token, which the page never sees.
- Everything crossing the boundary is plain `Data` / `String` / `Int`.
- The UI in `static/` is embedded into the Rust core in release builds (`rust-embed`); debug builds read
  it from disk so front-end edits show up on reload.

## Build (macOS app)

Needs Xcode with a macOS SDK matching the project's deployment target, and Rust 1.88+ (`rustup`).

```bash
xcodebuild -project "Sturdy Editor.xcodeproj" -scheme "Sturdy Editor" -destination 'platform=macOS' build
```

or open `Sturdy Editor.xcodeproj` and press ⌘R. The `MDEditorHelper` target runs
`scripts/build-rust-lib.sh` first (a **Run Script** phase placed *above* Compile Sources), which builds
`libmd_editor.a` with cargo for the architectures Xcode is building and puts it in
`$DERIVED_FILE_DIR/rust/`. The helper links it with the Other Linker Flags below.

One-time project setup and troubleshooting: see [XPC_SETUP.md](XPC_SETUP.md).

To drive the front end in a plain browser without the app, run the dev-only TCP server around the same
router:

```bash
cargo run --example server [port] [root]
```

### Things that must be right (they were the usual failures)

| Setting (MDEditorHelper target) | Value |
|---|---|
| Other Linker Flags | **three separate entries**: `-L$(DERIVED_FILE_DIR)/rust`, `-lmd_editor`, `-liconv` (one entry with spaces becomes a single bogus search path) |
| Run Script phase | **above** "Compile Sources"; Shell `/bin/bash`; script body `"$SRCROOT/scripts/build-rust-lib.sh"`; untick "Based on dependency analysis" |
| Product Bundle Identifier | `com.mdeditor.app.helper` (= `mdHelperServiceName`) |
| Info.plist File | `MDEditorHelper/Info.plist` (our file, with `CFBundleIdentifier`); Generate Info.plist File = No |
| User Script Sandboxing | No |
| App Sandbox | off (see "Sandbox" below) |

`MDEditorHelper/` contains the helper sources. `main.swift` exports `MDHelper.shared` with
`MDHelperProtocol`; the Xcode template files (`MDEditorHelper.swift`, `MDEditorHelperProtocol.swift`)
are unused leftovers and can be deleted. `MDHelperProtocol.swift` exists twice, byte-identical
(`Sturdy Editor/` and `MDEditorHelper/`); change both.

Rust tests (no Xcode needed): `cargo test`.

## How opening and saving work

- **Open** shows the system's own file panel (`NSOpenPanel`, in the app), so the editor gets the exact
  path. Nothing is searched for. The page calls `/api/pick`; the app intercepts it, shows the panel, and
  forwards the chosen path to the helper with its private `X-MD-Native` token, so the page itself cannot
  approve a path. Save (⌘S) overwrites that file; Save As… (⇧⌘S) uses the native save panel. Folders
  picked in the panel open as projects.
- **Drag & drop**: files and folders are caught natively (AppKit gives the exact path), so nothing is
  searched or guessed. If a drop gives no path, the core looks it up (Spotlight, otherwise a time-boxed
  search of Desktop/Documents/Downloads/iCloud Drive) and matches by name + identical content; if it
  can't tell, it asks once: "Choose the file...".
- Files you pick in the panel may live anywhere; everything else is limited to the root folder the app
  starts the core with (the home folder, plus `/Volumes`). Only files with an allowed extension (`.md`,
  `.markdown`, `.mdown`, `.txt` and the CodeMirror-supported code types listed in `src/paths.rs`, including
  C/C++, C#, PHP, Ruby, Scala, Lua, Perl, PowerShell, Groovy, Protobuf, CMake, SCSS/Sass/Less, JSON5,
  MDX, XML/plist, and properties/INI) can be read or written, and requests that don't come from the app's
  own page are rejected. Files outside the root can be allowed once from the chip panel and are
  remembered across restarts; project folders are approved when picked in the native panel.
- **Save safety chain**: per-path lock, text re-check of the bytes on disk (UTF-16, NUL bytes, or invalid
  UTF-8 open read-only), backup to `~/.sturdy-editor-backups/` (newest ~50), in-place write, fsync, and
  read-back verification. If the file changed on disk since it was opened, the app asks before
  overwriting.
- **Document sessions**: each tab has a rope mirror in the helper, maintained by small deltas and an
  append-only journal at `~/.sturdy-editor-drafts/`. Edits are fsynced to the journal before they are
  acknowledged; suspending a tab appends a snapshot; reopening recovers the draft. The real file is only
  written by Save (`/api/doc/flush`).

## API

All JSON except the `/api/export` form; POSTs need `X-MD-Editor: 1`; the page reaches the API only
through the app.

```
GET  /api/hello (api 5) · /api/ping · /media/{path} (Range supported)

POST /api/stats · /api/render · /api/export · /api/resolve · /api/hl/blocks
POST /api/pick · /api/picksave · /api/allow · /api/open · /api/last · /api/project/open
POST /api/read · /api/filemeta · /api/readrange · /api/fileinfo · /api/pathexists · /api/reveal · /api/ls · /api/rename · /api/trash
POST /api/getcursor · /api/setcursor · /api/fileicon
POST /api/save · /api/saveas
POST /api/doc/open · /api/doc/delta · /api/doc/text · /api/doc/stats · /api/doc/dirty · /api/doc/render · /api/doc/diff · /api/doc/flush · /api/doc/saveas · /api/doc/snapshot · /api/doc/close
```

The helper keeps the last caret/selection and viewport scroll position per linked file
(`/api/getcursor`, `/api/setcursor`). The page restores both and focuses the editor when a tab is
created or resumed; unlinked documents are never cached.

`/api/doc/*` is the per-tab document-session protocol: `/api/doc/open` creates or resumes a session
(rope mirror + journal), `/api/doc/delta` applies edit bursts, `/api/doc/text` reads the mirror in ≤1 MiB
chunks, `/api/doc/render` renders a window around the caret for large documents, `/api/doc/diff` computes
mirror-vs-disk changes for Compare, and `/api/doc/flush` is the only route that writes the real file.
`/api/render` renders Markdown in Rust with raw HTML disabled and per-block hashes; `/api/hl/blocks`
colours whole texts for preview code blocks; `/api/export` builds the standalone HTML attachment;
`/api/fileicon` returns a Nerd Font glyph + colour from the `devicons` crate; `/media/{path}` serves
images, GIFs, and videos with Range support.

## Large files

- The helper opens files up to `OPEN_LIMIT` (256 MB) in `src/docsession.rs`; above that it refuses to
  open the file rather than opening degraded.
- `BIG_LIMIT` in `static/js/bigfile.js` is 512 KiB. At or above it the editor uses lean options (no
  wrapping, folding, autocomplete, bracket matching, spellcheck, or writing suggestions; no undo-history
  serialization; no localStorage draft copy) and the huge-document flag guards memory-adjacent work.
  Every feature — preview, fence tool, Split, Compare, and the journal draft — stays available; there is
  no feature cutoff.
- `MAX_NATIVE_FILE_SIZE` is 10 MiB (`MAX_FILE` in `src/resolve.rs`): `/api/read` refuses files above it,
  so larger files are read in chunks through `/api/doc/text` (1 MiB) and Compare reads the disk copy via
  `/api/readrange` (1 MiB).
- The Rust core keeps a rope mirror per tab, maintained by small deltas and journaled to disk; the page
  never serializes the whole document for stats, dirty checks, or preview, and Compare uses
  `/api/doc/diff` for large diffs.
- Preview renders a window around the caret for large documents (cut at blank-line boundaries, with
  `moreTop`/`moreBottom`), so large files stay responsive.
- Compare uses `@codemirror/merge`; diffs over 200,000 combined characters are computed off the main
  thread (the bundled worker or `/api/doc/diff` from the mirror), and later edits re-diff incrementally
  with a 50 ms fallback timeout.
- Files with a line longer than 16 KiB disable language parsing and wrapping for that file (treated as
  plain text) to avoid stalls.
- Files that are UTF-16, contain a NUL byte, or are not valid UTF-8 open read-only; Save As still writes
  a new file.

## Syntax highlighting

- **Editor and Compare:** CodeMirror 6, bundled in `static/vendor/codemirror6.js` (classic IIFE exposing
  `window.CodeMirror6`) plus `static/vendor/cm-diff-worker.js`. Built from `codemirror6/` (see
  `codemirror6/README.md`). Language support includes Markdown/MDX (GFM tables, task lists, strikethrough,
  fenced code languages), JavaScript/JSX/TypeScript/TSX, JSON/JSON5/JSONC, HTML, CSS/SCSS/Sass/Less,
  Python, Java, C/C++, Rust, Go, XML/SVG/plist, SQL, YAML, PHP, Kotlin, Swift, C#, Scala, Dart,
  Objective-C, Shell, Ruby, TOML, properties/INI, Dockerfile, Lua, Perl, PowerShell, Diff, Groovy,
  Protobuf, CMake, and a custom log highlighter.
- **Preview:** Markdown is parsed and rendered in Rust with `pulldown-cmark` (tables, footnotes,
  strikethrough, task lists; raw HTML disabled). Fenced code blocks are coloured by `syntaxmate`
  (TextMate grammars) and mapped to the existing Prism `token` classes so the stylesheet and exported
  HTML keep the same look. `.log` files and fenced blocks tagged `log` use `tailspin` + `ansi-to-html`
  (`src/logs.rs`). Unknown languages fall back to plain text.
- **Aliases:** `OPEN_AS` in `src/highlight.rs` maps source names to a target language, e.g.
  `("bash", &["toml", "xml"])` means `OPEN_AS BASH=toml,xml`, applying Bash colouring to `.toml`/`.xml`
  files and fences. The editor's fence alias table is in `codemirror6/index.js` (`FENCE_ALIAS`).
- **Themes:** every colour in the app, including the CodeMirror editor, is a CSS variable in
  `static/style.css`; switching System/Dark/Light just changes `data-theme` (no re-highlighting).
- **Logs:** `.log` files and `log` fences use the dedicated log highlighter (custom stream parser in
  CodeMirror 6; `tailspin` in the preview).

## Rebuilding the CodeMirror 6 bundle

Node.js is needed **only to rebuild the bundle**, not to build or run the app. The bundle source lives in
`codemirror6/`:

```bash
cd codemirror6
npm install
npm run build
```

`npm run build` writes `static/vendor/codemirror6.js` (IIFE, `window.CodeMirror6`) and
`static/vendor/cm-diff-worker.js`. `npm run build_test` builds the ESM test bundle into
`codemirror6/vendor/`; `npm start` serves the test page at `http://localhost:5173/` (see
`codemirror6/README.md`). To add a language, update `LANGUAGES`, `EXT`, and `FENCE_ALIAS` in
`codemirror6/index.js` and rebuild. Rebuild the app after changing the bundle.

## The macOS app

- **Tabs**: ⌘T new, ⌘W close, ⌃Tab / ⌃⇧Tab switch, ⌘1-9 jump, ⌘O open, ⌘F search (CodeMirror search
  panel), ⌘R reload. Only a bounded number of tabs — `Max loaded tabs` (default 2, range 1–20, including
  the selected tab) — keep a live `WebPage`; background tabs are suspended (draft flushed to the helper
  journal and snapshot first) and rebuilt when selected, so memory stays flat however many files are
  open. Every tab loads `/?tab=<uuid>&session=<launch-id>&theme=…`; per-tab keys namespace drafts, name,
  view, link, line numbers, and other state. Open tabs and their drafts survive a relaunch.
- **Tab icons**: the Rust `devicons` crate picks the icon and colour for each file name
  (`POST /api/fileicon`); the app draws the glyph with the bundled *Symbols Nerd Font Mono*
  (`Sturdy Editor/Fonts/`, licence next to it).
- **Drag & drop**: drop files or folders on the tab bar or anywhere on the page. Files open in new tabs
  (a file that is already open is brought to the front; an untouched blank tab is replaced); folders
  open as projects.
- **Toolbar `+` / ⌘O**: adds a placeholder tab (or reuses the current one if it is still the untouched
  placeholder) and shows the native Open panel; the picked file replaces the placeholder and Compare is
  refreshed. Cancel keeps the placeholder tab. Folders picked here open as projects. The editor no longer
  has its own Open button.
- **Open a file**: Finder (Open With, drop on the icon, default app) or Terminal:

      /usr/bin/open -a "Sturdy Editor" "$file"

  Each file opens in a **new tab**. A file that is already open is brought to the front instead.
  Nothing is searched or guessed: the app passes the exact path to the helper.
- **Links** in the preview and `window.open` go to the default browser. Local images and videos opened
  from the preview open in their default app.
- **Settings** (⌘,): Theme (System/Dark/Light), Max loaded tabs, and a Shortcuts reference (bold ⌘B,
  italic ⌘I, link ⌘K, inline code ⌘E, indent Tab / outdent ⇧Tab, save ⌘S, save as ⇧⌘S, undo ⌘Z, redo ⇧⌘Z,
  zoom in ⌘+ / zoom out ⌘−, and the tab shortcuts).
- **Helper**: `MDEditorHelper.xpc` (see Architecture). Check it while the app runs:

      ps -o pid,ppid,rss,etime,args -p "$(pgrep -fi 'sturdy|mdeditor' | paste -sd, -)"

  Expect two processes, the app and `MDEditorHelper` (its parent is launchd, which is normal for an
  XPC service), no `md-editor` process and no listening TCP port. The web view's renderer
  (`com.apple.WebKit.WebContent`, shown as "Sturdy Editor Web Content" in Activity Monitor) is WebKit's
  own process and also expected. Logs: Console.app, subsystem `com.mdeditor.app`.
- **Sandbox**: the app and the helper are not sandboxed (`ENABLE_APP_SANDBOX = NO`); the core reads and
  writes your files by path. That is fine for a Developer ID (notarized) build. The Mac App Store
  requires the sandbox on every executable, which would also need security-scoped bookmarks handed from
  the app to the helper: a redesign of file access, not a setting.
- macOS may show a one-time prompt to let the app access Documents, Desktop or Downloads: choose Allow.

## If something doesn't link

Click the chip next to the file name ("Linked" / "Unsaved" / "Not linked"). It shows the file path, size,
and an Open in Finder button, or what the page can and can't reach and the exact fix. On macOS you may see
a one-time prompt to let the app access Documents, Desktop or Downloads: choose Allow.

## Credits

- Editor and Compare view powered by [CodeMirror 6](https://codemirror.net/).
- Preview syntax colouring uses syntaxmate (TextMate grammars) and tailspin for logs.
- Tab icons use the `devicons` crate and *Symbols Nerd Font Mono*.

## License

Sturdy Editor is licensed under the **GPL-3.0-or-later license**. See [LICENSE](LICENSE) for details.
