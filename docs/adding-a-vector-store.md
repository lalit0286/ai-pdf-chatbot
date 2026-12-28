# Adding a vector store

The app stores chunk vectors behind one interface, `VectorStore` in [`packages/ai-core/src/vector-store/vector-store.ts`](../packages/ai-core/src/vector-store/vector-store.ts). Two implementations exist: in-memory (tests only) and a local SQLite file (development). This guide explains how to add another, such as a real vector database, and what to ask when choosing one. It recommends none.

## What an adapter must do

Read the interface's comments first. The rules every adapter must keep:

| Rule                                                                                                           | Why                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `search` returns only vectors with the query's `userId` **and** `embeddingSpace`, filtering **before** ranking | One user must never see another's chunks. Filtering after a global top-K can also return too few results                       |
| `documentIds: []` returns `[]`                                                                                 | An empty filter means "none of them", never "everything"                                                                       |
| `score` is cosine similarity, −1 to 1, higher is closer                                                        | The rest of the app (and Phase 8's thresholds) relies on one meaning. Convert distances, e.g. similarity = 1 − cosine distance |
| Results sorted by score descending, ties by `chunkId` ascending                                                | Stable results, so tests and citations don't flicker                                                                           |
| `upsert` is idempotent, keyed by (`chunkId`, `embeddingSpace`), and all or nothing                             | Retries must be harmless; a half-written batch must not look complete                                                          |
| A vector whose length differs from its space's is `dimension_mismatch`                                         | Mixing lengths means mixing models                                                                                             |
| Two spaces never mix, even for the same chunk ID                                                               | A model change re-embeds into a new space; old vectors must not answer new queries                                             |
| `deleteByDocument(id, { keep })` removes the document's vectors, in every space, except `keep`                 | Deletes and stale-vector cleanup                                                                                               |
| `listByDocument` and `listDocumentIds` return keys only                                                        | Resuming a run, and the consistency check                                                                                      |
| Failures are `VectorStoreError`; only `unavailable` and `cancelled` are temporary                              | The job queue retries temporary failures and fails the rest                                                                    |
| Honour `signal`                                                                                                | Shutdown and job expiry cancel work                                                                                            |
| No database-specific type in the interface                                                                     | The rest of the app must not change when the database does                                                                     |

Use the shared helpers in ai-core so every adapter validates the same way: `checkRecords` (dimensions, IDs, finite and non-zero vectors, normalized), `checkQuery` (required user and space, `topK` 1–100, `minScore` −1–1), `compareMatches` and `TopK` (ordering), `throwIfCancelled`.

## Steps

1. **Create the adapter** in `apps/api/src/integrations/vector-store/<name>-vector-store.ts`, implementing `VectorStore`. Map the database's own errors to `VectorStoreError`: connection errors → `unavailable`, bad input → `invalid_input`. Never put the database's client types in signatures other code sees.
2. **Choose the storage shape.** Store `chunkId`, `documentId`, `userId`, `embeddingSpace` and the vector. Don't store chunk text: PostgreSQL holds it, and `findChunksForUser` reads it with an ownership check. Index (or partition by) `userId` and `embeddingSpace`, plus `documentId` for deletes. Most databases need the dimensions fixed per collection or table, so use one per embedding space, or validate against a record of each space's dimensions, as the SQLite store does with its `spaces` table.
3. **Convert scores** to cosine similarity. If the database can store vectors normalized (the app normalizes them anyway), inner product and cosine rank the same way.
4. **Register it** in `integrations/vector-store/config.ts`: add the name to `VECTOR_STORE`, its settings (URL, key, collection) to the env shape, and its case in `createVectorStore`. Keep secrets in `.env` and add them to the logger's redaction paths.
5. **Run the contract suite** against it. Add a test file that calls the shared suite:

   ```ts
   import { describeVectorStoreContract } from "./vector-store-contract";

   describeVectorStoreContract("my-store", async () => ({
     store: await openMyStore({ collection: `test-${randomUUID()}` }), // an EMPTY store
     reopen: () => openMyStore({ collection: same }), // optional: same data, new connection
     cleanup: () => dropCollection(same),
   }));
   ```

   The suite covers insert, replace, search order, ties, top-K, minimum score, the document filter, the empty filter, user isolation (another user's exact match, even when asked for by document ID), delete with and without `keep`, wrong dimensions, separate embedding spaces, input validation, cancellation, close, and persistence across a reopen. If the adapter needs a server, name the file `*.db.test.ts` or `*.live.test.ts` so `pnpm check` stays offline, and add the config the existing `vitest.*.config.ts` files use.

6. **Check approximate search.** The contract uses a handful of vectors, which most databases search exactly anyway. With an ANN index, also measure recall on a realistic set: run the same queries with exact search and with the index, and compare the top-K.
7. **Move existing vectors.** Point `VECTOR_STORE` at the new store, then run `pnpm vectors:reindex --all` (dry run: shows chunks and estimated tokens), then `--apply`. The worker re-embeds every chunk into the new store. Afterwards run `pnpm vectors:check`.

## Questions to ask when comparing

The answers below were checked in each project's official documentation on 27 December 2026. Versions and limits change: check again before deciding.

### Questions for any candidate

- **Exact or approximate?** Can you ask for exact search when you need to (for testing recall, or small tenants)?
- **Filtering:** does the user filter run before the nearest-neighbour search, or after it? Can a filtered search return fewer than K results?
- **Multitenancy:** one collection with a user field, one collection per user, or namespaces/partitions? What does the vendor recommend for many small tenants?
- **Score meaning:** distance or similarity? For cosine, does a higher number mean closer?
- **Dimensions:** the maximum for the index (it can be lower than for storage), and whether one collection can hold several.
- **Idempotent upsert by ID**, delete by a metadata field (`documentId`), and batch size limits.
- **Consistency:** is a write searchable as soon as it returns, or eventually?
- **Running it locally:** embedded, a Docker container, or a cloud account only? Does the TypeScript client need a running server? Does it work on Windows?
- **Cost and limits** of the free tier, and what data leaves your machine.
- **Licence** and who maintains it.

### What the documentation says today

**pgvector** (a PostgreSQL extension; [README](https://github.com/pgvector/pgvector))

- Current version 1.0.0. Installed into PostgreSQL (Homebrew, apt, Docker images; on Windows it is built with Visual Studio's C++ tools and `nmake`).
- Distance operators: `<->` L2, `<=>` cosine distance, `<#>` negative inner product. Cosine similarity = 1 − `<=>`.
- Without an index the search is exact. HNSW and IVFFlat indexes are approximate, with build options (`m`, `ef_construction`; `lists`) and query-time settings (`hnsw.ef_search`, `ivfflat.probes`).
- Indexed `vector` columns are limited to 2,000 dimensions (`halfvec` to 4,000).
- Filtered HNSW queries can return fewer rows: "Results are limited by the max number of tuples to visit". The README covers iterative index scans as the remedy. **To check:** which `hnsw.iterative_scan` setting is the default in your version.
- Same database as the app: a transaction could cover rows and vectors together. This app deliberately keeps vectors out of PostgreSQL for now; using pgvector would mean a new migration in a separate table, not vector columns on `documents`.

**Qdrant** (a server; [docs](https://qdrant.tech/documentation/))

- A dedicated server (Docker image `qdrant/qdrant`); the JavaScript client talks to it over REST. Qdrant Cloud has a free tier.
- Distances: Dot, Cosine, Euclid, Manhattan. With Cosine, vectors are normalized on upload. Results come in decreasing similarity order.
- HNSW by default; [exact search](https://qdrant.tech/documentation/concepts/search/) can be requested per query, the option "to not use the approximate search (ANN)".
- [Multitenancy](https://qdrant.tech/documentation/guides/multiple-partitions/): "Creating a separate collection for each tenant is rarely the most efficient approach". Partitioning by a payload field "is efficient for a large number of small, similarly-sized tenants", and the field can be marked `is_tenant=true`.
- Payload (metadata) indexes are recommended for filtered fields, created before ingesting data.

**Chroma** (a server, or embedded in Python; [docs](https://docs.trychroma.com/))

- The [distance](https://docs.trychroma.com/docs/collections/configure) is set per collection: "The default is `l2` (squared L2 norm)", "other possible values are `cosine` (cosine similarity), and `ip` (inner product)". Results are distances, lower is closer: with `cosine`, similarity = 1 − distance. Choose `cosine` (or `ip`) when creating the collection, because the default is L2.
- HNSW index with `ef_construction`, `ef_search` and `max_neighbors` settings.
- Metadata filters with `where` (`$eq`, `$in`, `$and`, `$or`, …).
- From TypeScript, the client connects to a Chroma server started with `chroma run --path …` ([client-server mode](https://docs.trychroma.com/docs/run-chroma/client-server)). The in-process mode is Python only. Chroma Cloud is the hosted option.

**Pinecone** (hosted only; [docs](https://docs.pinecone.io/))

- A cloud service with a TypeScript SDK; there is no local server to run for development.
- [Limits](https://docs.pinecone.io/reference/api/database-limits): dense vectors up to 20,000 dimensions, `top_k` up to 10,000, upserts up to 1,000 records or 2 MB per batch (96 with integrated embedding).
- [Multitenancy](https://docs.pinecone.io/guides/index-data/implement-multitenancy): "use one namespace per tenant". Filtering by metadata instead "has significant performance and cost tradeoffs compared to using namespaces."
- Deletes by ID, by metadata filter, or a whole namespace.
- The Starter (free) plan has limits on indexes, namespaces, storage and monthly reads and writes, in one region.
- **To check:** how scores are reported for each metric. The semantic-search guide prints scores but doesn't explain them, so confirm that higher means closer for cosine before converting.

### Points specific to this app

- User isolation is the one rule that cannot bend: prefer a design where the user is part of the partition or a pre-filter, and keep the contract suite's isolation tests.
- Everything is rebuildable from PostgreSQL. Migrating stores is a reindex, so the choice can change later.
- At the local store's measured speed (README, "The local store"), exact search is enough up to roughly 20,000 vectors per user.
