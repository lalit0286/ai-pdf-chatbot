import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/server.ts"],
  format: "esm",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Workspace packages export TypeScript source, so they are compiled into the
  // bundle. Everything from npm stays external.
  noExternal: [/^@pdf-chat\//],
});
