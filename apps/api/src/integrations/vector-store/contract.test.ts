import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryVectorStore } from "./memory-vector-store";
import { openSqliteVectorStore } from "./sqlite-vector-store";
import { describeVectorStoreContract } from "./vector-store-contract";

describeVectorStoreContract("memory", () =>
  Promise.resolve({ store: new MemoryVectorStore(), cleanup: () => Promise.resolve() }),
);

describeVectorStoreContract("sqlite", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vector-store-"));
  const file = path.join(dir, "nested", "vectors.sqlite");
  return {
    store: await openSqliteVectorStore({ path: file }),
    reopen: () => openSqliteVectorStore({ path: file }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});
