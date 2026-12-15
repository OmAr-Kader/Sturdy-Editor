// codemirror6/diff-worker.js
import { diff } from "@codemirror/merge";

self.onmessage = (event) => {
  const { a, b, scanLimit } = event.data;
  try {
    const changes = diff(a, b, { scanLimit });
    self.postMessage({
      changes: changes.map((c) => [c.fromA, c.toA, c.fromB, c.toB]),
    });
  } catch (error) {
    self.postMessage({ error: String((error && error.message) || error) });
  }
};
