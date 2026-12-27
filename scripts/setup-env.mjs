// Creates local env files from the examples. Existing files are never
// overwritten; instead, variables added to an example since the file was
// created are listed, so they can be copied over by hand.
import { copyFileSync, constants, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const files = [
  [".env.example", ".env"],
  ["apps/web/.env.example", "apps/web/.env.local"],
];

/** Names assigned in an env file, including commented-out `# NAME=` examples. */
function variableNames(path, { includeCommented }) {
  const pattern = includeCommented ? /^\s*#?\s*([A-Z][A-Z0-9_]*)=/ : /^\s*([A-Z][A-Z0-9_]*)=/;
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => pattern.exec(line)?.[1])
    .filter(Boolean);
}

for (const [from, to] of files) {
  const fromPath = fileURLToPath(new URL(from, root));
  const toPath = fileURLToPath(new URL(to, root));
  try {
    copyFileSync(fromPath, toPath, constants.COPYFILE_EXCL);
    process.stdout.write(`created ${to}\n`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Uncommented lines only from the example: commented ones are optional.
    const present = new Set(variableNames(toPath, { includeCommented: true }));
    const missing = variableNames(fromPath, { includeCommented: false }).filter(
      (name) => !present.has(name),
    );
    process.stdout.write(
      missing.length === 0
        ? `kept existing ${to}\n`
        : `kept existing ${to}, which is missing: ${missing.join(", ")} (copy them from ${from})\n`,
    );
  }
}
