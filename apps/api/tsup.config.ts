import { defineConfig } from "tsup";

export default defineConfig({
  // Named entries keep the output paths stable:
  // - server and worker: the two processes;
  // - pdfjs-child: the throwaway process one PDF is parsed in, started by the
  //   worker (and the chunk-pdf tool) from next to their own bundle;
  // - scripts: commands production can run, e.g. node dist/scripts/storage-cleanup.js
  entry: {
    server: "src/server.ts",
    worker: "src/worker.ts",
    "pdfjs-child": "src/extraction/pdfjs-child.ts",
    "scripts/storage-cleanup": "src/scripts/storage-cleanup.ts",
    "scripts/chunk-pdf": "src/scripts/chunk-pdf.ts",
    "scripts/embed-compare": "src/scripts/embed-compare.ts",
    "scripts/embed-search": "src/scripts/embed-search.ts",
    "scripts/vectors-search": "src/scripts/vectors-search.ts",
    "scripts/vectors-reindex": "src/scripts/vectors-reindex.ts",
    "scripts/vectors-check": "src/scripts/vectors-check.ts",
  },
  format: "esm",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Workspace packages export TypeScript source, so they are compiled into the
  // bundle. Everything from npm stays external.
  noExternal: [/^@pdf-chat\//],
  // Keep "node:" in imports: node:sqlite (the local vector store) exists only
  // under that prefix, and tsup would otherwise rewrite it to "sqlite".
  removeNodeProtocol: false,
});
