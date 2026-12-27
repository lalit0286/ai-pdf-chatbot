// `prisma migrate dev` with any extra arguments (e.g. --name add_x), followed
// by `prisma generate`: Prisma 7 no longer regenerates the client on migrate.
import { spawnSync } from "node:child_process";

function prisma(args) {
  const result = spawnSync("prisma", args, {
    stdio: "inherit",
    // node_modules/.bin/prisma is a .cmd shim on Windows.
    shell: process.platform === "win32",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

prisma(["migrate", "dev", ...process.argv.slice(2)]);
prisma(["generate"]);
