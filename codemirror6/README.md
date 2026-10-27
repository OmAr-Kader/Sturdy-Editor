# CodeMirror 6 vendor bundle

Builds `vendor/codemirror6.js` (one file, global `CodeMirror6`) with language support, the One Dark theme and a `.log` highlighter.

```
src/index.js     all editor + language code (bundle entry)
src/test.html    test page: lists files from examples/, opens them in CodeMirror 6
src/test.js      tiny Node server for the test page (no dependencies)
vendor/          build output
examples/        sample files to test with
```

## Run

```bash
npm install
npm run build          # -> vendor/codemirror6.js
npm start              # test page at http://localhost:5173/
```

Use another examples folder:

```bash
EXAMPLES_DIR="/Users/omar-kader/Downloads/Temp/untitled folder/examples" npm start
# or: node src/test.js "/path/to/examples"
```

`npm test` = build + start. `npm run dev` rebuilds on every change in `src/`.

The test page has a **Hide/Show line numbers** button, a file filter, and shows the detected language.

## Use in your project

```html
<script src="vendor/codemirror6.js"></script>
<script>
  const ed = CodeMirror6.createEditor({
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

Exports: `createEditor`, `detectLanguage(filename)`, `languageExtension(name)`, `languageNames()`, `LANGUAGES`, `logLanguage`.

## Languages

Official packages: JavaScript/JSX/TypeScript/TSX, JSON, HTML, CSS, SCSS/Sass, Less, Markdown, Python, Java, C/C++, Rust, Go, XML/SVG/plist, SQL, YAML, PHP.
Legacy modes: Kotlin, Swift, C#, Scala, Dart, Objective-C, Shell, Ruby, TOML, properties/ini, Dockerfile, Lua, Perl, PowerShell, diff/patch, Groovy/Gradle, Protobuf, CMake.
Add one: import it in `src/index.js`, add it to `LANGUAGES` and the `EXT` map, rebuild.

## `.log` highlighting

Detected for `*.log` and `*.log.N`. Highlights timestamps, `FATAL/ERROR/WARN/INFO/DEBUG/TRACE` (uppercase), URLs, numbers (`30s`, `1.5MB`), quoted strings and `key=value` fields. Colors are in `logHighlightStyle` in `src/index.js`.
