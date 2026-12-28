import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openSqliteVectorStore } from "./sqlite-vector-store";

const script = fileURLToPath(new URL("../../test/vector-store-process.ts", import.meta.url));

function runProcess(file: string, user: string, count: number) {
  return new Promise<{ user: string; written: number; searches: number }>((resolve, reject) => {
    const child = fork(script, [file, user, String(count)], {
      execArgv: ["--import", "tsx", "--no-warnings"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("message", (message) =>
      resolve(message as { user: string; written: number; searches: number }),
    );
    child.on(
      "exit",
      (code) => code !== 0 && reject(new Error(`${user} exited with ${code}: ${stderr}`)),
    );
  });
}

describe("the SQLite store used by two processes at once", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "vector-store-mp-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lets both open a new file, write and search at the same time, and keeps every vector", async () => {
    const file = path.join(dir, "shared.sqlite");
    const results = await Promise.all([
      runProcess(file, "ann", 1500),
      runProcess(file, "bob", 1500),
    ]);
    expect(results.map((r) => r.written)).toEqual([1500, 1500]);

    // A third connection, like the API reading what the worker wrote.
    const store = await openSqliteVectorStore({ path: file });
    try {
      expect(await store.listDocumentIds()).toHaveLength(6);
      for (const user of ["ann", "bob"]) {
        const docs = ["0", "1", "2"].map((n) => `${user}-doc-${n}`);
        const keys = (await Promise.all(docs.map((d) => store.listByDocument(d)))).flat();
        expect(keys).toHaveLength(1500);
        const [best] = await store.search({
          userId: user,
          embeddingSpace: "space",
          vector: [1, 0, 0.5],
        });
        expect(best?.chunkId).toBe(`${user}-chunk-0`);
      }
    } finally {
      await store.close();
    }
  }, 60_000);
});
