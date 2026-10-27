// Tiny dev server (no dependencies):
//   /               -> project files (src/test.html, vendor/...)
//   /api/files      -> JSON list of files in the examples folder
//   /api/file?path= -> text content of one example file
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const examples = path.resolve(process.env.EXAMPLES_DIR || process.argv[2] || path.join(root, "examples"));
const port = Number(process.env.PORT) || 5173;
const MAX_BYTES = 15 * 1024 * 1024;

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };
const SKIP = new Set(["node_modules", ".git", ".DS_Store"]);

async function walk(dir, base = "") {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(path.join(dir, e.name), rel)));
    else if (e.isFile()) out.push({ path: rel, size: (await fs.stat(path.join(dir, e.name))).size });
  }
  return out;
}

const inside = (dir, p) => p === dir || p.startsWith(dir + path.sep);
const send = (res, code, body, type = "text/plain; charset=utf-8") => {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
};

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === "/api/files") {
      const files = (await walk(examples)).sort((a, b) => a.path.localeCompare(b.path));
      return send(res, 200, JSON.stringify({ dir: examples, files }), "application/json");
    }

    if (url.pathname === "/api/file") {
      const file = path.resolve(examples, url.searchParams.get("path") || "");
      if (!inside(examples, file)) return send(res, 403, "Forbidden");
      const stat = await fs.stat(file);
      if (stat.size > MAX_BYTES) return send(res, 413, `File too large (${stat.size} bytes)`);
      const buf = await fs.readFile(file);
      if (buf.subarray(0, 8000).includes(0)) return send(res, 415, "Binary file – not shown");
      return send(res, 200, buf);
    }

    const rel = decodeURIComponent(url.pathname === "/" ? "/src/test.html" : url.pathname);
    const file = path.resolve(root, "." + rel);
    if (!inside(root, file) || file.includes(`${path.sep}node_modules${path.sep}`)) return send(res, 403, "Forbidden");
    send(res, 200, await fs.readFile(file), (MIME[path.extname(file)] || "application/octet-stream"));
  } catch (err) {
    send(res, err.code === "ENOENT" ? 404 : 500, err.code === "ENOENT" ? "Not found" : String(err));
  }
}).listen(port, () => {
  console.log(`Test page:  http://localhost:${port}/`);
  console.log(`Examples:   ${examples}`);
});
