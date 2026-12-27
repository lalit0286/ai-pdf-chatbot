// Creates local env files from the examples. Existing files are never overwritten.
import { copyFileSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const files = [
  [".env.example", ".env"],
  ["apps/web/.env.example", "apps/web/.env.local"],
];

for (const [from, to] of files) {
  try {
    copyFileSync(
      fileURLToPath(new URL(from, root)),
      fileURLToPath(new URL(to, root)),
      constants.COPYFILE_EXCL,
    );
    process.stdout.write(`created ${to}\n`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    process.stdout.write(`kept existing ${to}\n`);
  }
}
