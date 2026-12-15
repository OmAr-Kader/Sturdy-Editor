# CodeMirror 6 vendor bundle

Builds `../static/vendor/codemirror6.js` (a classic IIFE that exposes `window.CodeMirror6`) plus `../static/vendor/cm-diff-worker.js` (the background diff worker), with language support, the One Dark theme and a `.log` highlighter.

```
index.js         all editor + language code (bundle entry)
diff-worker.js   worker entry: computes a @codemirror/merge diff off the main thread
src/test.html    test page: lists files from examples/, opens them in CodeMirror 6
src/test.js      tiny Node server for the test page (no dependencies)
vendor/          test build output (ESM, npm run build_test)
examples/        sample files to test with
```

## Run

```bash
npm install
npm run build          # -> ../static/vendor/codemirror6.js (IIFE) + cm-diff-worker.js
npm run build_test     # -> vendor/codemirror6.js (ESM) + cm-diff-worker.js (for the test page)
npm start              # test page at http://localhost:5173/
```

Use another examples folder:

```bash
EXAMPLES_DIR="/Users/omar-kader/Downloads/Temp/untitled folder/examples" npm start
# or: node src/test.js "/path/to/examples"
```

The test page has a **Hide/Show line numbers** button, a file filter, and shows the detected language. Its **Large diff test** button generates 50,000 lines with roughly 30% changed, computes the diff in the worker, builds the merge view from the result, and checks responsiveness, warning output, and live re-diffing while typing in pane B.

## Use in your project

The production bundle is a classic script. Load it before your own scripts, with `cm-diff-worker.js` next to it:

```html
<script src="vendor/codemirror6.js"></script>
<script>
  const { createEditor } = window.CodeMirror6;

  const ed = createEditor({
    parent: document.getElementById("editor"),
    doc: text,
    filename: "app.log",     // language detected from the name
    lineNumbers: true,
  });
  ed.setValue(newText, "Main.kt");   // swap content + language
  ed.setLanguage("python");          // or set by name
  ed.setLineNumbers(false);          // hide the number bar
  ed.getValue();
</script>
```

Exports (on `window.CodeMirror6`): `createEditor`, `createCompareView`, `computeDiff`, `cancelDiff`, `detectLanguage(filename)`, `languageExtension(name)`, `languageNames()`, `LANGUAGES`, `logLanguage`.

## Comparing large documents

`MergeView` normally computes its initial full diff synchronously. For large documents, compute it in a worker first and pass the result to `createCompareView`:

```html
<script src="vendor/codemirror6.js"></script>
<script>
  const { computeDiff, createCompareView } = window.CodeMirror6;

  computeDiff(originalText, modifiedText).then((changes) => {
    const compare = createCompareView({
      parent: document.getElementById("compare"),
      original: originalText,
      modified: modifiedText,
      changes,
    });
  });
</script>
```

`computeDiff()` returns a `Promise<Change[]>`; `cancelDiff()` aborts the current call and rejects its promise with an `AbortError`. Starting a new `computeDiff()` call also cancels the previous one.

When `changes` is supplied, the initial build reuses that diff. Later edits use the normal incremental re-diff with a 50 ms fallback timeout, so editing a huge changed block stays bounded. If a fallback diff covers more than 200,000 characters combined, the bundle logs `[compare] synchronous diff on N chars` as a diagnostic. A caller-supplied `diffConfig.override` is still honored for edits; if both `changes` and an override are supplied, the precomputed changes win on the initial build, and keeping them consistent is the caller's responsibility.

`setOriginalValue()` and `setModifiedValue()` are unchanged, but replacing a large document triggers a synchronous full diff. For large reloads, rebuild the view with `computeDiff()` and `createCompareView({ changes })` instead.

## Languages

Official packages: JavaScript/JSX/TypeScript/TSX, JSON, HTML, CSS, SCSS/Sass, Less, Markdown, Python, Java, C/C++, Rust, Go, XML/SVG/plist, SQL, YAML, PHP.
Legacy modes: Kotlin, Swift, C#, Scala, Dart, Objective-C, Shell, Ruby, TOML, properties/ini, Dockerfile, Lua, Perl, PowerShell, diff/patch, Groovy/Gradle, Protobuf, CMake.
Add one: import it in `index.js`, add it to `LANGUAGES` and the `EXT` map, rebuild.

## `.log` highlighting

Detected for `*.log` and `*.log.N`. Highlights timestamps, `FATAL/ERROR/WARN/INFO/DEBUG/TRACE` (uppercase), URLs, numbers (`30s`, `1.5MB`), quoted strings and `key=value` fields. Colors are in `logHighlightStyle` in `index.js`.
