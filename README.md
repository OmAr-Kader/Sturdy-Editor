# Markdown Editor (Rust / axum)

Colored code fences (Shiki) in the editor and the preview. Offline. The UI in `static/` is compiled
into the Rust core in release builds.

## Architecture

```
MD Editor.app (SwiftUI + WebKit)
   │  page is loaded as mdeditor://app/ ; every request goes through a WKURLSchemeHandler
   ▼
XPC  (com.mdeditor.app.helper)
   ▼
MDEditorHelper.xpc  (Swift, tiny)
   │  C FFI: md_init / md_request / md_response_free   (MDEditorHelper/md_editor.h)
   ▼
libmd_editor.a  (this crate, axum Router run in-process with tower `oneshot`)
```

- **No TCP port, no Unix socket, no child process.** The Rust core is a static library linked into
  `MDEditorHelper.xpc`, which is embedded in the app (`Contents/XPCServices/`). launchd starts it on the
  first request, keeps one instance per app, restarts it after a crash, and it ends with the app. After a
  restart the app re-sends the configuration (`start` is idempotent).
- A panic in Rust is caught at the FFI boundary and reported as an error code / HTTP 500; it never
  unwinds into Swift.
- The XPC service is private to the app, so no other process can reach the core. Requests are still
  checked: `Host` must be `app`, `Origin` must be `mdeditor://app`, POSTs need `X-MD-Editor: 1`.
- Everything crossing the boundary is plain `Data` / `String` / `Int`.

## Build (macOS app)

Needs Xcode (macOS 26.5 SDK or the one in `MACOSX_DEPLOYMENT_TARGET`) and Rust 1.85+ (`rustup`).

```bash
xcodebuild -project MDEditor.xcodeproj -scheme MDEditor -destination 'platform=macOS' build
```

or open `MDEditor.xcodeproj` and press ⌘R. The `MDEditorHelper` target runs
`scripts/build-rust-lib.sh` first (a **Run Script** phase placed *above* Compile Sources), which builds
`libmd_editor.a` with cargo for the architectures Xcode is building and puts it in
`$DERIVED_FILE_DIR/rust/`. The helper links it with the Other Linker Flags below.

One-time project setup and troubleshooting: see [XPC_SETUP.md](XPC_SETUP.md).

### Things that must be right (they were the usual failures)

| Setting (MDEditorHelper target) | Value |
|---|---|
| Other Linker Flags | **three separate entries**: `-L$(DERIVED_FILE_DIR)/rust`, `-lmd_editor`, `-liconv` (one entry with spaces becomes a single bogus search path) |
| Run Script phase | **above** "Compile Sources"; Shell `/bin/bash`; script body `"$SRCROOT/scripts/build-rust-lib.sh"`; untick "Based on dependency analysis" |
| Product Bundle Identifier | `com.mdeditor.app.helper` (= `mdHelperServiceName`) |
| Info.plist File | `MDEditorHelper/Info.plist` (our file, with `CFBundleIdentifier`); Generate Info.plist File = No |
| User Script Sandboxing | No |
| App Sandbox | off (see "Sandbox" below) |

`MDEditorHelper/` must contain only `main.swift`, `MDHelper.swift`, `MDHelperProtocol.swift`,
`md_editor.h`, `MDEditorHelper-Bridging-Header.h` and `Info.plist`. Leftover Xcode template files
(`MDEditorHelper.swift`, `MDEditorHelperProtocol.swift`, the template `main.swift`) make the service
reject the app's calls (`startWithConfig:reply:` "not in the interface").
`MDHelperProtocol.swift` exists twice, byte-identical (`MDEditor/` and `MDEditorHelper/`); change both.

Rust tests (no Xcode needed): `cargo test`.

## 🎥 How it works

<img src="Screenshots/Screenshot-1.gif" alt="1"/>

## How opening and saving work
- **Open** shows the system's own file panel (`NSOpenPanel`, in the app), so the editor gets the exact
  path. Nothing is searched for. The app then calls `/api/pick` with its private `X-MD-Native` token;
  the page itself cannot approve a path. Save / Ctrl+Cmd+S overwrites that file.
- **Drag & drop**: files are caught natively (AppKit gives the exact path), so nothing is searched or
  guessed. If a drop gives no path, the core looks it up (Spotlight, otherwise a time-boxed search of
  Desktop/Documents/Downloads) and matches by name + identical content; if it can't tell, it asks once:
  "Choose the file...".
- Files you pick in the panel may live anywhere; everything else is limited to the root folder the app
  starts the core with (plus `/Volumes`). Only files with an allowed extension (`.md`, `.markdown`,
  `.mdown`, `.txt` and the code types listed in `src/paths.rs`) can be read or written, and requests
  that don't come from the app's own page are rejected.

## API (all JSON; POSTs need `X-MD-Editor: 1`; the page reaches it only through the app)
`GET /api/hello` (api 5) · `GET /api/ping` · `POST /api/stats` · `/api/export` · `/api/resolve` ·
`/api/pick` · `/api/picksave` · `/api/allow` · `/api/open` · `/api/last` · `/api/getcursor` ·
`/api/setcursor` · `/api/fileicon` · `/api/read` · `/api/ls` · `/api/diff` · `/api/save` · `/api/saveas` ·
`GET /media/{path}` (Range supported)

The helper keeps the last caret/selection per linked file (`/api/getcursor`, `/api/setcursor`). The page
restores it and focuses the editor when a tab is created or resumed; unlinked documents are never cached.

## Large files

`MAX_NATIVE_FILE_SIZE` in `static/js/bigfile.js` defaults to 500 KiB. Files larger than that use the
bundled CodeMirror 6 editor; smaller files keep the native textarea, spell checking, writing
suggestions, and the existing Rust syntax-colour overlay unchanged.

The Rust core reports metadata first and sends large source in bounded `/api/readrange` chunks,
avoiding one giant JSON/XPC transfer. CodeMirror owns large-file editing and virtualizes its DOM.
Large Preview and Compare use separate read-only CodeMirror views, so no native textarea/highlight
layer can overlap or drift. The top-bar view controls remain unchanged. Large drafts are not copied
to localStorage, and a dirty large-file tab is kept alive until saved.

Syntax aliases are configured in `src/highlight.rs` through the static `OPEN_AS` table. For example,
`("bash", &["toml", "xml"])` means `OPEN_AS BASH=toml,xml`, applying Bash colouring to those file
extensions and fenced-code tags. `.log` and ` ```log ` use the dedicated log highlighter.

## If something doesn't link
Click the chip next to the file name ("Linked . file.md" / "Not linked"). It shows what the page can
and can't reach and the exact fix. On macOS you may see a one-time prompt to let the app access
Documents, Desktop or Downloads: choose Allow.

## Syntax highlighting (Shiki)

Code is colored by [Shiki](https://shiki.style) (TextMate grammars, the same family VS Code uses).
It runs fully offline from one classic script, no modules and no network.

`static/vendor/` holds:

| File | What it is |
|---|---|
| `marked.umd.js` | Markdown parser |
| `purify.min.js` | HTML sanitizer |
| `shiki.bundle.js` | Shiki + the chosen grammars + themes in one file. **Generated, do not edit by hand.** Exposes `window.ShikiHL` (`init`, `has`, `codeToHtml`) |
| `SHIKI-LICENSE.txt` | Shiki license |
| `VERSION.txt` | Shiki version the bundle was built with |

- The bundle uses Shiki's JavaScript regex engine, so there is **no WASM file** to load.
- Light and dark themes are both emitted as CSS variables (`--shiki-light`, `--shiki-dark`), so
  switching the app theme needs no re-highlighting.
- An unknown language falls back to plain text (`ShikiHL.has(lang)` tells you if a language is loaded).

## Add a language or theme (rebuild the bundle)

Node.js is needed **only to rebuild the bundle**, not to build or run the app. Do it in a scratch
folder outside the repo so the project stays clean. The list of bundled languages and themes lives in
`scripts/shiki/entry.js`.

1. Check the language id: `node -e "import('shiki').then(s=>console.log(Object.keys(s.bundledLanguages).join('\n')))"`
   (run inside the scratch folder after step 2).
2. Build:

   ```bash
   PROJECT="/path/to/this/repo"
   mkdir -p ~/Downloads/Temp/shiki-build && cd ~/Downloads/Temp/shiki-build
   npm init -y
   npm i shiki @shikijs/langs @shikijs/themes esbuild
   cp "$PROJECT/scripts/shiki/entry.js" .
   ```

3. Edit `entry.js` (also in `scripts/shiki/`): add `import <name> from '@shikijs/langs/<id>'` and add
   `<name>` to the `langs` array. Add an alias in `static/app.js` if the file extension differs from the
   language id.
4. Bundle and copy:

   ```bash
   npx esbuild entry.js --bundle --minify --format=iife --outfile=shiki.bundle.js
   cp shiki.bundle.js "$PROJECT/static/vendor/shiki.bundle.js"
   cp node_modules/shiki/LICENSE "$PROJECT/static/vendor/SHIKI-LICENSE.txt"
   node -p "'shiki ' + require('./node_modules/shiki/package.json').version" > "$PROJECT/static/vendor/VERSION.txt"
   ```

5. Rebuild the app.

## The macOS app

- **Tabs**: ⌘T new, ⌘W close, ⌃Tab / ⌃⇧Tab switch, ⌘1-9 jump, ⌘O open, ⌘F find, ⌘R reload.
  Only the selected tab owns a `WebPage`; background tabs are suspended (their draft is flushed to
  web storage first) and rebuilt when selected, so any number of open files costs ONE web-content
  process. Every tab has its own cached draft (`/?tab=<id>` namespaces the editor's localStorage
  keys), so tabs never overwrite each other. Open tabs and their drafts survive a relaunch.
- **Tab icons**: the Rust `devicons` crate picks the icon and colour for each file name
  (`POST /api/fileicon`); the app draws the glyph with the bundled *Symbols Nerd Font Mono*
  (`MDEditor/Fonts/`, licence next to it).
- **Drag & drop**: drop `.md` files on the tab bar or anywhere on the page. Each opens in a new tab
  (a file that is already open is brought to the front; an untouched blank tab is replaced).
- **Toolbar `+` / ⌘O**: adds a placeholder tab (or reuses the current one if it is still the untouched
  placeholder) and shows the native Open panel; the picked file replaces the placeholder and Compare is
  refreshed. Cancel keeps the placeholder tab. The editor no longer has its own Open button.
- **Open a file**: Finder (Open With, drop on the icon, default app) or Terminal:

      /usr/bin/open -a "Sturdy Editor" "$file"

  Each file opens in a **new tab**. A file that is already open is brought to the front instead.
  Nothing is searched or guessed: the app passes the exact path to the helper.
- **Links** in the preview and `window.open` go to the default browser.
- **Helper**: `MDEditorHelper.xpc` (see Architecture). Check it while the app runs:

      ps -o pid,ppid,rss,etime,args -p "$(pgrep -fi 'md ?editor|mdeditor' | paste -sd, -)"

  Expect two processes, the app and `MDEditorHelper` (its parent is launchd, which is normal for an
  XPC service), no `md-editor` process and no listening TCP port. The web view's renderer
  (`com.apple.WebKit.WebContent`, shown as "MD Editor Web Content" in Activity Monitor) is WebKit's
  own process and also expected. Logs: Console.app, subsystem `com.mdeditor.app`.
- **Sandbox**: the app and the helper are not sandboxed (`ENABLE_APP_SANDBOX = NO`); the core reads and
  writes your files by path. That is fine for a Developer ID (notarized) build. The Mac App Store
  requires the sandbox on every executable, which would also need security-scoped bookmarks handed from
  the app to the helper: a redesign of file access, not a setting.
- macOS may show a one-time prompt to let the app access Documents, Desktop or Downloads: choose Allow.

## License

Markdown Editor is licensed under the **GPL-3.0-or-later license**. See [LICENSE](LICENSE) for details.

<!--
xcodebuild -project MDEditor.xcodeproj \
           -scheme MDEditor \
           -destination 'platform=macOS' \
           ONLY_ACTIVE_ARCH=YES \
           build
-->