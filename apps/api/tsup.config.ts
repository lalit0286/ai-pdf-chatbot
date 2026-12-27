import { defineConfig } from "tsup";

export default defineConfig({
  // The cleanup command ships too, so production can run it: node dist/scripts/storage-cleanup.js
  entry: ["src/server.ts", "src/scripts/storage-cleanup.ts"],
  format: "esm",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Workspace packages export TypeScript source, so they are compiled into the
  // bundle. Everything from npm stays external.
  noExternal: [/^@pdf-chat\//],
});
