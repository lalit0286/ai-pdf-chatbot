// A separate process that writes to and searches a SQLite vector store, for
// the two-process test. Usage (forked): <file> <user> <count>
import { openSqliteVectorStore } from "../integrations/vector-store/sqlite-vector-store";

const [file, user, countText] = process.argv.slice(2);
if (!file || !user || !countText) throw new Error("usage: <file> <user> <count>");
const count = Number(countText);

const store = await openSqliteVectorStore({ path: file, busyTimeoutMs: 10_000 });
let searches = 0;
for (let i = 0; i < count; i += 10) {
  // Small transactions interleave with the other process's writes.
  await store.upsert(
    Array.from({ length: Math.min(10, count - i) }, (_, j) => ({
      chunkId: `${user}-chunk-${i + j}`,
      documentId: `${user}-doc-${(i + j) % 3}`,
      userId: user,
      embeddingSpace: "space",
      vector: [1, (i + j) / count, 0.5],
    })),
  );
  // And read while the other process may be writing.
  const results = await store.search({
    userId: user,
    embeddingSpace: "space",
    vector: [1, 0, 0.5],
  });
  if (results.some((r) => !r.chunkId.startsWith(`${user}-`)))
    throw new Error("saw another user's vector");
  searches++;
}
await store.close();
process.send?.({ user, written: count, searches });
