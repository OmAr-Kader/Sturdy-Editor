# One-time Xcode setup for the XPC helper

The Rust core now runs inside a native XPC service, `MDEditorHelper.xpc`, instead of a child
process on a Unix socket. All source files are already in the project; Xcode just needs the new
**target** (a target cannot be added reliably by editing `project.pbxproj` by hand).

## 1. Create the target
1. **File ▸ New ▸ Target… ▸ macOS ▸ XPC Service**
2. Product Name `MDEditorHelper`, Language **Swift**, **Embed in Application: MDEditor**.
3. Xcode generates template files in a folder named `MDEditorHelper/`, which already holds ours.
   If it asks to replace files, replace with ours; otherwise delete Xcode's template files
   (its own `main.swift`, `Info.plist`, `MDEditorHelper.swift`, `MDEditorHelperProtocol.swift`) so
   only these remain: `main.swift`, `MDHelper.swift`, `MDHelperProtocol.swift`, `md_editor.h`,
   `MDEditorHelper-Bridging-Header.h`, `Info.plist`.

## 2. Build settings of MDEditorHelper (All configurations)
| Setting | Value |
|---|---|
| Product Bundle Identifier | `com.mdeditor.app.helper` (must match `mdHelperServiceName`) |
| Generate Info.plist File | No |
| Info.plist File | `MDEditorHelper/Info.plist` |
| Objective-C Bridging Header | `MDEditorHelper/MDEditorHelper-Bridging-Header.h` |
| Other Linker Flags | **three separate entries** (use + for each): `-L$(DERIVED_FILE_DIR)/rust`, `-lmd_editor`, `-liconv`. One entry with spaces is passed as a single bogus search path and fails with undefined `_md_init` |
| Default Actor Isolation | **nonisolated** |
| Swift Language Version | 5 (same as the app) |
| User Script Sandboxing | No |
| macOS Deployment Target, Team, Signing | same as the MDEditor app |
| App Sandbox | **off** (remove the capability if the template added it; the app is unsandboxed too) |
| Hardened Runtime | on |

## 3. Build the Rust core before compiling
MDEditorHelper ▸ Build Phases ▸ **＋ ▸ New Run Script Phase**. New phases land at the bottom: drag it to the top, **above "Compile Sources"**. Put the command in the large script box (not in the Shell field):
```
"$SRCROOT/scripts/build-rust-lib.sh"
```
Shell field `/bin/bash`; untick **Based on dependency analysis**. (Cargo itself skips unchanged work.)

## 4. The protocol file (nothing to do)
`MDHelperProtocol.swift` exists twice, byte-identical: `MDEditor/` (seen by the app) and
`MDEditorHelper/` (seen by the helper). Each target only compiles files inside its own folder,
so there is no Target Membership to tick. If you ever change the protocol, change BOTH copies.

## 5. Check the embedding (normally done by step 1)
MDEditor target ▸ Build Phases: a dependency on `MDEditorHelper`, and an **Embed XPC Services**
copy phase (Destination: *XPC Services*) containing `MDEditorHelper.xpc` with **Code Sign On Copy**.

## 6. Build and check
Run the app, then in Terminal:
```
ls "<DerivedData>/…/MD Editor.app/Contents/XPCServices"      # → MDEditorHelper.xpc
pgrep -fl MDEditorHelper                                       # → one process while the app runs
```

## If something fails
* `'md_editor.h' file not found` → add `$(SRCROOT)/MDEditorHelper` to *Header Search Paths*.
* `library 'md_editor' not found` → the Run Script phase is below Compile Sources or missing;
  check the Other Linker Flags path.
* Undefined symbols `_md_init` / `_md_request` / `_md_response_free` → check the linker flags are three separate entries and the phase runs above Compile Sources; otherwise add the libraries Rust reports with
  `cargo rustc --lib --release -- --print native-static-libs` to Other Linker Flags.
* "The Markdown Editor helper did not start" → the service's bundle identifier differs from
  `mdHelperServiceName` in `MDHelperProtocol.swift`, or it is not embedded (step 5).
* Folders like Desktop/Documents are blocked → macOS asks for access on first use and attributes
  it to **MD Editor**; allow it in System Settings ▸ Privacy & Security ▸ Files and Folders.
* `launchd ... does not have a CFBundleIdentifier` (log) → `MDEditorHelper/Info.plist` is Xcode's template; replace it with ours.
* `Exception ... not in the interface of the remote object (startWithConfig:reply:)` → Xcode's template `main.swift` / `MDEditorHelper*.swift` files are still in `MDEditorHelper/`; use ours and delete the template ones.
