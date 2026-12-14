Done (implemented and verified live; see "## Open UX" in prompt/report.md):
1. First paint is never the placeholder when a file is expected (stored link or ?open/?file handover): the editor starts empty and the file or its loading progress is the first thing on screen. Fresh tabs and no-server pages keep the sample.
2. The chip panel shows the file name, its full location and its size, with an "Open in Finder" button (/api/reveal, open -R) instead of the diagnostics report and "Copy report". Size comes from /api/fileinfo (stat only, same path policy as reading, no size cap).
