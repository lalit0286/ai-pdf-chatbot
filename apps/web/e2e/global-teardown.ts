import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { E2E_STORAGE_DIR, E2E_VECTOR_DIR } from "../playwright.config";

/**
 * The e2e build points next-env.d.ts at .next-e2e/types. Regenerating the
 * types for the default build directory puts it back, so the editor, `next
 * dev` and `pnpm typecheck` keep using .next.
 */
export default function globalTeardown(): void {
  const { NEXT_DIST_DIR: _distDir, ...env } = process.env;
  execFileSync("pnpm", ["exec", "next", "typegen"], { env, stdio: "pipe" });
  // The uploads the tests made.
  rmSync(E2E_STORAGE_DIR, { recursive: true, force: true });
  rmSync(E2E_VECTOR_DIR, { recursive: true, force: true });
}
