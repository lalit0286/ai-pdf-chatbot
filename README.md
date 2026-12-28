# AI PDF Chatbot

Upload PDFs, ask questions, and get streamed answers that cite the passages they came from.

**Status: Phase 8 of 12.** Accounts work, and signed-in users can upload PDFs, see them listed, preview, download and delete them, within a per-user storage quota. A background worker extracts each PDF's text, splits it into chunks, [embeds](#embeddings) every chunk and stores the vectors in a [vector store](#vector-store), then marks the document **Ready**. The **Search** page [retrieves](#retrieval) the passages of your documents closest to a question, with their file, page and score. Nothing writes an answer yet: answers arrive in Phase 9, the chat screen in Phase 10.

## Requirements

- Node.js 22.18+, 24.11+ or 26+
- pnpm 10 (`npm install -g pnpm@10`)
- PostgreSQL 18: Docker with Compose v2 is the easiest way, or [your own server](#using-your-own-postgresql)

No API key is needed to run the app. The [embedding tools](#the-learning-tools) need a provider: a Gemini or OpenAI key, or a free local [Ollama](#setup-b-ollama-free-and-local).

## Setup

```bash
pnpm install     # also generates the Prisma client
pnpm setup:env   # creates .env and apps/web/.env.local, never overwrites
pnpm db:up       # starts PostgreSQL in Docker and waits until it is healthy
pnpm db:deploy   # applies the migrations
pnpm dev         # web on http://localhost:3000, API on http://localhost:4000, and the worker
```

Open http://localhost:3000. It should say **API connected** and offer **Create an account**. After registering you land on `/dashboard`; **Documents** in the sidebar is where PDFs are uploaded. With the default settings they are stored in `apps/api/storage/`, which git ignores. Stop the API and the page switches to an error within about 10 seconds. http://localhost:4000/api/health/ready answers 200 when the database is reachable and 503 when it is not.

**Upgrading from an earlier phase?** Your `.env` predates the new settings, and the API refuses to start without `DATABASE_URL` and `JWT_SECRET`. Run `pnpm setup:env`: it lists the variables your file is missing. Copy them from `.env.example`, then run `pnpm db:deploy` for any new migration. Phase 4 added the upload and storage settings. Phase 5 adds a migration (`pnpm db:deploy`) and the [processing settings](#processing-settings), which all have defaults. Phase 6 adds the optional [embedding settings](#embedding-settings), commented out in `.env.example`, and no migration.

## Commands

| Command                       | What it does                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `pnpm dev`                    | Runs the web app, the API and the worker, with reload                                                 |
| `pnpm dev:api`/`pnpm dev:web` | Runs one app (`dev:api` runs the API and its worker)                                                  |
| `pnpm dev:worker`             | Runs only the background worker                                                                       |
| `pnpm check`                  | Formatting, lint, types and unit tests                                                                |
| `pnpm test`                   | Unit tests only (no database needed)                                                                  |
| `pnpm test:db`                | Integration tests against PostgreSQL                                                                  |
| `pnpm test:e2e`               | Browser tests (see below)                                                                             |
| `pnpm build` / `pnpm start`   | Builds and runs the production bundles                                                                |
| `pnpm format`                 | Formats the code                                                                                      |
| `pnpm db:up` / `pnpm db:down` | Starts / stops the Docker database                                                                    |
| `pnpm db:migrate`             | Creates and applies a migration (dev)                                                                 |
| `pnpm db:deploy`              | Applies pending migrations, no prompts                                                                |
| `pnpm db:generate`            | Regenerates the Prisma client                                                                         |
| `pnpm db:studio`              | Opens Prisma Studio to browse the data                                                                |
| `pnpm storage:cleanup`        | Reports stored files without documents and documents without files ([details](#cleanup))              |
| `pnpm chunk:pdf <file.pdf>`   | Prints a PDF's chunks and statistics, no database needed ([details](#the-learning-tool))              |
| `pnpm embed:compare`          | Embeds sentences, prints their similarities ([details](#the-learning-tools))                          |
| `pnpm embed:search <pdf> "q"` | Searches one PDF by meaning, in memory ([details](#the-learning-tools))                               |
| `pnpm test:embeddings:live`   | Provider contract against the real provider; only with `EMBEDDING_LIVE_TEST=1`                        |
| `pnpm vectors:search`         | The Search page's retrieval, from the command line ([details](#the-search-tool))                      |
| `pnpm retrieval:calibrate`    | Measures the embedding model's scores and suggests a minimum ([details](#choosing-the-minimum-score)) |
| `pnpm vectors:reindex`        | Re-embeds missing or outdated vectors; dry run by default ([details](#reindex-and-check))             |
| `pnpm vectors:check`          | Reports missing, stale and orphaned vectors; dry run by default ([details](#reindex-and-check))       |

## Architecture

Dependencies point one way: apps depend on packages, never the reverse.

| Package             | Responsibility                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `apps/web`          | Next.js UI. Talks to the API over HTTP only                                                                              |
| `apps/api`          | Express API and the background worker: HTTP, auth, jobs, adapters (embedding providers in `src/integrations/embeddings`) |
| `packages/shared`   | Zod schemas and types that form the contract between web and API                                                         |
| `packages/ai-core`  | RAG steps with no I/O: cleaning, chunking, the embedding interface, vector maths and retrieval                           |
| `packages/database` | Prisma schema, migrations, client and ownership-scoped queries                                                           |

Workspace packages export TypeScript source, so there is no package build step. `tsup` bundles them into the API and Next.js compiles them into the web app.

### Request path in the API

```
request ID + logging → security headers → CORS → /api/health, /api/health/ready
  → rate limit → JSON body → /api/auth, /api/documents, /api/search → 404 → error handler
```

- `GET /api/health` is the **liveness** check. It makes no database call, so a database outage never gets the API restarted.
- `GET /api/health/ready` is the **readiness** check. It runs `SELECT 1` with a `DATABASE_READY_TIMEOUT_MS` timeout (default 2 s) and answers 503 `SERVICE_UNAVAILABLE` when the database does not answer. The cause goes to the server log only, never to the response.
- On SIGTERM the API stops accepting connections, lets open requests finish, then closes the database pool.

Every failure leaves through `middleware/error-handler.ts` in one shape:

```json
{ "error": { "code": "NOT_FOUND", "message": "No route for GET /api/x", "requestId": "…" } }
```

`requestId` also appears in the `X-Request-Id` header and in the server logs.

## Configuration

| File                  | Read by         | Contains                                            |
| --------------------- | --------------- | --------------------------------------------------- |
| `.env`                | `apps/api` only | Server settings and secrets (the embedding API key) |
| `apps/web/.env.local` | `apps/web` only | `NEXT_PUBLIC_API_URL`, which is visible in browsers |

The files are separate so that API keys are never loaded into the Next.js process. Every variable is documented in the matching `.env.example`. The API validates them at startup and exits with a list of problems if any are wrong.

## Database

PostgreSQL through Prisma ORM 7. The schema is in `packages/database/prisma/schema.prisma` and migrations, committed as SQL, are in `packages/database/prisma/migrations`.

```
users ─┬─< documents ─┬─< document_chunks
       │              └─< conversation_documents >─┐
       ├─< conversations ─┬────────────────────────┘
       │                  └─< messages
       └─< refresh_tokens
```

| Table                    | Purpose                                                       |
| ------------------------ | ------------------------------------------------------------- |
| `users`                  | Accounts. Emails are stored lower-cased and trimmed           |
| `documents`              | Uploaded PDFs and their processing status                     |
| `document_chunks`        | Extracted text passages, one per `(document_id, chunk_index)` |
| `conversations`          | Chat threads                                                  |
| `conversation_documents` | Which PDFs a conversation uses as context                     |
| `messages`               | Chat messages, with a JSON citation snapshot in `sources`     |
| `refresh_tokens`         | Hashes of refresh tokens (used from Phase 3)                  |

**Embeddings are not stored in PostgreSQL.** They live behind the [vector-store interface](#vector-store), keyed by chunk ID and embedding space. PostgreSQL records only which embedding space each Ready document was indexed in (`documents.embedding_space`), and the embedding bookkeeping (`embedding_attempts`, `embedding_started_at`, `embedded_at`).

### Deletes

| Deleting…      | Also deletes (`ON DELETE CASCADE`)                           | Keeps                            |
| -------------- | ------------------------------------------------------------ | -------------------------------- |
| a user         | all their documents, chunks, conversations, messages, tokens | other users' data                |
| a document     | its chunks and its conversation links                        | conversations and their messages |
| a conversation | its messages and its document links                          | the documents                    |

Message `sources` is a snapshot rather than a foreign key, so an answer keeps its citations after the document is deleted.

The database cannot delete what lives outside it: the stored PDF and the vectors. `deleteDocument()` deletes the row first and returns the `storageKey`, so the document disappears for the user at once; the caller then removes the file and the vectors. If that cleanup fails, what remains is an orphaned file or vector, never a row pointing at nothing. Phases 4 and 7 add the cleanup, plus a sweep for orphans, and vector search only returns chunks of documents the user still owns.

### Ownership

Application code reaches documents and conversations only through the functions in `packages/database/src/repositories`. Each one takes the caller's `userId` and filters by it **in the query** (`WHERE id = ? AND user_id = ?`), never by loading a row and checking it afterwards. Another user's record and a missing one give the same result: `null`, which the API will turn into 404.

Linking documents to a conversation is all or nothing: if the conversation or any document is not the user's, nothing is linked. PostgreSQL also enforces this on its own: `conversation_documents` carries a `user_id` that is part of composite foreign keys to both `conversations (id, user_id)` and `documents (id, user_id)`, so a cross-user link is rejected even if application code gets it wrong.

### Indexes

| Index                                                                            | Serves                                               |
| -------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `documents (user_id, created_at DESC, id DESC)`                                  | "My documents, newest first", with keyset pagination |
| `conversations (user_id, updated_at DESC, id DESC)`                              | "My conversations, most recently active first"       |
| `messages (conversation_id, created_at, id)`                                     | A conversation's history in order                    |
| `document_chunks (document_id, chunk_index)` unique                              | One chunk per position; a document's chunks in order |
| `conversation_documents` primary key `(conversation_id, document_id)`            | A conversation's documents; no duplicate links       |
| `conversation_documents (document_id)`                                           | Cascades when a document is deleted                  |
| `documents (id, user_id)`, `conversations (id, user_id)` unique                  | Ownership lookups and the composite foreign keys     |
| `refresh_tokens (user_id)`                                                       | Revoking all of a user's sessions                    |
| `refresh_tokens (family_id)`                                                     | Revoking one login on logout or reuse detection      |
| `refresh_tokens (expires_at)`                                                    | The hourly deletion of expired tokens                |
| `users (email)`, `documents (storage_key)`, `refresh_tokens (token_hash)` unique | Lookups by those values; no duplicates               |

PostgreSQL does not index foreign keys by itself. Every foreign key above is the leading column of some index, so cascading deletes never scan a whole table. The `id` in the list indexes is a tie-breaker: rows created in the same millisecond still have a stable order across pages.

Some rules Prisma cannot express are hand-written `CHECK` constraints at the end of the first migration: normalized emails, non-negative sizes and chunk indexes, and page numbers from 1.

### Changing the schema

1. Edit `packages/database/prisma/schema.prisma`.
2. `pnpm db:migrate --name describe_the_change` creates a migration in `prisma/migrations`, applies it and regenerates the client. Commit the SQL.
3. Deployments run `pnpm db:deploy`, which only applies committed migrations.

`db:migrate` uses a temporary shadow database to detect drift, so its user needs permission to create databases. The Docker user has it. Many hosted providers do not: there, create migrations against a local database and only run `db:deploy` against the hosted one.

The generated client is in `packages/database/src/generated` (git-ignored). `pnpm install` generates it and `pnpm db:migrate` regenerates it. Run `pnpm db:generate` after pulling a schema change.

### Using your own PostgreSQL

Docker is optional. PostgreSQL 18 is the tested version; the schema uses no 18-only features, so recent older versions should work too. Put the server's URL in `.env` and skip `db:up` and `db:down`.

**Installed locally** (for example with Homebrew `brew install postgresql@18`, or Postgres.app):

```bash
psql -d postgres -c "CREATE ROLE pdf_chat LOGIN PASSWORD 'pdf_chat' CREATEDB;"
psql -d postgres -c "CREATE DATABASE pdf_chat OWNER pdf_chat;"
```

The default `.env` URLs then work as they are. `CREATEDB` lets `db:migrate` create its shadow database and `test:db` create the test database. If Docker's PostgreSQL also wants port 5432, set `POSTGRES_PORT` in `.env` to another port and use it in both URLs.

**Hosted** (Neon, Supabase, RDS, …): use the connection string the provider gives you, usually with `?sslmode=require`. Run `pnpm db:deploy` to create the tables. Never point `TEST_DATABASE_URL` at a hosted database that holds real data.

**Time zones.** The API runs every database session in UTC, whatever the server's own time zone. Before Phase 5 it did not, and Prisma's PostgreSQL adapter sends times without a UTC offset. So on a server not set to UTC (an installed PostgreSQL usually takes the computer's zone), timestamps written by earlier phases are shifted by that zone's offset. Docker's PostgreSQL runs in UTC, so its data is unaffected. For local development data, the simplest fix is a fresh database.

### Integration tests

`pnpm test:db` runs against a real PostgreSQL database named in `TEST_DATABASE_URL`. The tests empty every table, so they refuse to start when:

- `TEST_DATABASE_URL` is not set,
- it points at the same server and database as `DATABASE_URL` (comparing host, port and name, so `localhost` and `127.0.0.1` count as the same), or
- its database name does not contain `test`.

On start the tests create the database if it is missing and apply the migrations with `prisma migrate deploy`. They cover unique constraints, cascade deletes, cross-user reads, updates, deletes and links, and the readiness endpoint with the database up. The "database down" readiness cases need no database and run in `pnpm test`.

## Authentication

### Endpoints

| Endpoint                  | Auth           | Origin check | Rate limit (per 15 min)               | Result                                  |
| ------------------------- | -------------- | ------------ | ------------------------------------- | --------------------------------------- |
| `POST /api/auth/register` | none           | yes          | 5 per IP                              | 201, session; 409 `CONFLICT` if taken   |
| `POST /api/auth/login`    | none           | yes          | 10 failures per IP and 10 per account | 200, session; 401 `INVALID_CREDENTIALS` |
| `POST /api/auth/refresh`  | refresh cookie | yes          | 60 per IP                             | 200, new session; 401 `UNAUTHORIZED`    |
| `POST /api/auth/logout`   | refresh cookie | yes          | general limit                         | 204, always                             |
| `GET /api/auth/me`        | Bearer token   | no           | general limit                         | 200, `{ user }`; 401 `UNAUTHORIZED`     |

A session response is `{ accessToken, tokenType: "Bearer", expiresIn, user }`. The refresh token is never in a body: it arrives in a cookie. Request and response schemas are in `packages/shared/src/schemas/auth.ts`.

### Tokens

|           | Access token                                                                 | Refresh token                                                                                       |
| --------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Format    | JWT, HS256 (jose); algorithm, issuer, audience, type and expiry are verified | 32 random bytes; the database stores only its SHA-256                                               |
| Lifetime  | 15 minutes (`ACCESS_TOKEN_TTL_SECONDS`)                                      | 14 days, renewed by each refresh (`REFRESH_TOKEN_TTL_DAYS`)                                         |
| Stored in | JavaScript memory of the open tab only                                       | `HttpOnly; SameSite=Strict; Path=/api/auth` cookie, `Secure` and `__Secure-` prefixed in production |
| Sent as   | `Authorization: Bearer …`                                                    | the browser attaches the cookie to `/api/auth` requests only                                        |

Handlers behind `requireAuth` get the user ID from `currentUserId(req)`, which reads the verified token. A user ID in a body, query or URL is never trusted.

### Rotation and reuse detection

Each login starts a token _family_. Every refresh revokes the presented token and issues its successor in one transaction: a conditional `UPDATE … WHERE revoked_at IS NULL` locks the row, so of two simultaneous refreshes exactly one succeeds. Presenting a token that was already revoked means two parties hold it, so the whole family is revoked: the attacker and the user are both signed out of that login, and other logins stay signed in.

What a stolen token allows:

- **A refresh token** works until the next refresh by either party. Whoever refreshes second triggers reuse detection and ends the login.
- **An access token** works until it expires, at most 15 minutes. It cannot be revoked (no server-side lookup), which is why it is short-lived.

Because a legitimate client never sends the same refresh token twice, the web app serializes refreshes: within a tab, parallel 401s share one refresh; across tabs, the Web Locks API makes the second tab wait and then use the cookie the first one just received.

### Passwords

Argon2id with the first OWASP configuration (19 MiB, 2 iterations, 1 lane). A login with a hash made under older parameters re-hashes it. Passwords are normalized to NFKC, must be 15 to 128 characters (NIST SP 800-63B-4 for passwords without a second factor), and have no composition rules. An unknown email is verified against a dummy hash, so it takes as long as a wrong password and gets the same error.

Emails are trimmed and lower-cased by the shared schema before storage and lookup, and a database constraint rejects anything else.

### XSS and CSRF

- **XSS.** Neither token is in `localStorage`, `sessionStorage` or a script-readable cookie. Script injected into the page could still use the in-memory access token, and call `/refresh` while the page is open: no browser token scheme survives XSS. The defences are React's escaping, no `dangerouslySetInnerHTML`, and a Content Security Policy in Phase 11.
- **CSRF.** The access token is a header, which a forged request cannot add. The cookie endpoints are protected by `SameSite=Strict`, an `Origin` check against `CORS_ORIGINS` (which also covers other origins on the same site, which SameSite does not), and JSON bodies that require a CORS preflight. Login and registration are checked too, against login CSRF.

**Deployment constraint:** the web app and the API must be on the same site (for example `app.example.com` and `api.example.com`), or `SameSite=Strict` keeps the cookie from being sent.

### The JWT secret

`JWT_SECRET` must be at least 32 characters. The placeholder in `.env.example` works locally and is refused when `NODE_ENV=production`. Generate a real one:

```bash
openssl rand -base64 48
# or
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Changing it invalidates every access token at once, but nobody is signed out: clients get a 401 and refresh silently, since refresh tokens do not depend on the secret. To sign everyone out, revoke the refresh tokens as well (`UPDATE refresh_tokens SET revoked_at = now()`).

### Expired refresh tokens

The API deletes expired refresh tokens 5 seconds after startup and then hourly (`modules/auth/token-cleanup.ts`). Every instance runs it and the `DELETE` is idempotent. Revoked tokens are kept until they expire, because presenting one is how reuse is detected. A scheduled job can take this over at deployment (Phase 12).

### In the browser

- `/login` and `/register` use React Hook Form with the shared Zod schemas, inline errors tied to their fields with `aria-describedby`, focus on the first invalid field, a form-level `role="alert"`, and `autocomplete` values for password managers.
- On page load the app calls `/refresh` to restore the session. Until it knows, protected and guest pages show a placeholder, so protected content never flashes and the server-rendered HTML never contains it.
- Signed-out visitors to a protected page go to `/login?next=…` and come back afterwards. Only internal paths are accepted as `next`. Signed-in users skip `/login` and `/register`.
- Logout clears the token and the TanStack Query cache, and tells other tabs through a `BroadcastChannel`.

These guards are for the user experience. The API checks the token on every request.

### Known gaps

- No password reset, email verification, social login or multi-factor authentication.
- Registration reveals whether an email has an account (409). Without email verification this cannot be avoided; the register rate limit slows scanning.
- No absolute session lifetime: a session used at least every 14 days never expires. No "sign out everywhere" or session list.
- No check against breached-password lists.
- The account rate limit lets someone block logins to an account they know for 15 minutes.
- Rate-limit counters are per process; several API instances need a shared store.
- After logout, an access token already handed out keeps working until it expires (up to 15 minutes).

### Browser tests

`pnpm test:e2e` runs Playwright against a production build of the web app (port 3100, built into `apps/web/.next-e2e`) the API (port 4100) and a worker, on `TEST_DATABASE_URL`, with 5-second access tokens. It does not disturb a running `pnpm dev`. Run `pnpm test:db` once first, which creates the test database. It covers registration, staying signed in across a reload, inline errors, protected-route redirects and return paths, open-redirect protection, logout across tabs, silent recovery from an expired access token, and two tabs refreshing at the same moment. For documents, it covers:

- uploading eleven PDFs together with one bad file of each kind;
- paging, and search kept in the URL across a reload;
- preview, download and confirmed delete;
- cancelling and retrying an upload;
- uploading after the access token has expired;
- the dashboard counts;
- the navigation on a phone-sized screen;
- background processing: statuses changing by themselves, the page count, chunks with their overlap, and a failed (password-protected) PDF's reason and retry.

Uploads go to a temporary directory that is removed afterwards.

Playwright's own Chromium needs `pnpm --filter @pdf-chat/web exec playwright install chromium`. To use an installed Chrome instead: `E2E_BROWSER_CHANNEL=chrome pnpm test:e2e`.

## Documents and storage

### Endpoints

All require `Authorization: Bearer <access token>`. Another user's document answers exactly like a missing one: 404 `NOT_FOUND`.

| Endpoint                        | Does                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `POST /api/documents`           | Uploads one PDF (multipart, field `file`). 201 with the document                          |
| `GET /api/documents`            | `?page=&pageSize=&q=&status=`: newest first, filename search, status filter, storage used |
| `GET /api/documents/:id`        | Metadata. Never includes the storage key                                                  |
| `GET /api/documents/:id/file`   | The PDF, with range requests. `?download=1` for an attachment                             |
| `DELETE /api/documents/:id`     | Deletes the document and its file. 204                                                    |
| `POST /api/documents/:id/retry` | Queues a `FAILED` document again. 202; 409 `CONFLICT` if it has not failed                |
| `GET /api/documents/:id/chunks` | `?page=&pageSize=` (max 100): its chunks in order, with the settings that made them       |

One file per request: the web app sends several requests for several files, so each has its own progress, cancel and error. Uploads have their own rate limit per user (`UPLOAD_RATE_LIMIT_MAX` per `UPLOAD_RATE_LIMIT_WINDOW_MS`), on top of the per-IP limit.

### An upload, step by step

1. `requireAuth` runs before anything reads the body. An anonymous upload gets a 401 and its body is never parsed.
2. A `Content-Length` far over the limit, or one that cannot fit in the remaining quota, is refused before reading.
3. busboy streams the file part through a check and into storage. Nothing holds the whole file in memory. Storage writes to `.incoming/<random>.part` and renames it to `documents/<random UUID>.pdf` only when complete.
4. The row is inserted in a transaction that first locks the user's row (`SELECT … FOR UPDATE`), then sums their file sizes. Simultaneous uploads by one user therefore check the quota one after another and cannot overshoot it. If the insert fails, or the quota is full, the stored file is deleted again.
5. In the same transaction, the processing job is queued ([why](#a-document-and-its-job-commit-together)).
6. 201 with status `PENDING`, which the UI labels **Queued**.

Every refused upload is answered with `Connection: close`, so a client still sending a large file stops instead of uploading the rest for nothing.

### What is checked during the upload

| During the request                                                  | Error                        |
| ------------------------------------------------------------------- | ---------------------------- |
| Declared type is `application/pdf`                                  | 415 `UNSUPPORTED_MEDIA_TYPE` |
| Starts with `%PDF-`                                                 | 422 `INVALID_FILE`           |
| Not empty, and `%%EOF` within the last 1 KB (not visibly cut short) | 422 `INVALID_FILE`           |
| At most `UPLOAD_MAX_BYTES`, counted while streaming                 | 413 `PAYLOAD_TOO_LARGE`      |
| Fits in `USER_STORAGE_QUOTA_BYTES`                                  | 413 `QUOTA_EXCEEDED`         |

The request does not parse the PDF: parsing a hostile file belongs in the worker's isolated process, not in the API. A file can pass all of these and still be broken, encrypted or image-only; [processing](#processing) finds those and marks the document `FAILED` with a reason. The browser checks type and size before sending, for quick feedback; the API decides.

### Filenames and storage keys

The storage key is generated on the server (`documents/<UUID>.pdf`); nothing from the user is ever part of a path. The local driver also refuses any key outside a strict pattern, and any path that resolves outside its root. The filename shown in the UI is cleaned:

- directory parts are dropped (`../../etc/passwd.pdf` becomes `passwd.pdf`);
- control, zero-width and bidirectional-override characters are removed;
- characters reserved on Windows become `_`;
- it is normalised to NFC, cut to 200 characters, and ends in `.pdf`.

The raw name is kept in `originalFilename` for reference and never returned.

### Serving files

`GET /api/documents/:id/file` sends `Content-Type: application/pdf`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cache-Control: private, no-store` and a `Content-Disposition` built by the `content-disposition` package, with an ASCII fallback and an RFC 8187 UTF-8 name. Range requests get 206 (one range) or 416; a malformed or multi-range header gets the whole file.

The web app never puts the access token in a URL. It fetches the PDF with the Authorization header, wraps it in a `Blob` typed `application/pdf`, and shows it in an iframe from a `blob:` URL, which can only open in the browser's PDF viewer. The preview loads the whole file; ranges are there for other clients.

### When something fails halfway

| Failure                                          | What is left                                     | Recovery                       |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------------ |
| Client aborts, or the file is refused mid-stream | Nothing: the partial file is removed             | none needed                    |
| Database insert fails after the file is stored   | Nothing: the file is deleted again               | none needed                    |
| The API process dies mid-upload                  | A `.incoming/*.part` file                        | `pnpm storage:cleanup --apply` |
| It dies between storing the file and the insert  | A file with no row                               | `pnpm storage:cleanup --apply` |
| Deleting the file fails after the row is deleted | A file with no row, logged at error with its key | `pnpm storage:cleanup --apply` |

Deletes remove the row first, then the file. The document is gone for the user at once, and a failure can only leave an orphaned file, never a row pointing at nothing.

### Cleanup

```bash
pnpm storage:cleanup                         # report only (the default)
pnpm storage:cleanup --apply                 # also delete orphaned and partial files
pnpm storage:cleanup --min-age-minutes=120   # default 60
node apps/api/dist/scripts/storage-cleanup.js   # the same, from a production build
```

It lists stored files that no document points at, partial uploads, and documents whose file is missing. Anything newer than the minimum age is skipped, since it may be an upload in progress. Before deleting, it checks each file again, so a file whose row appeared since the report is kept. Documents without files are only reported: deleting a user's document automatically is not a call a script should make. Restore the file, or delete the document through the API.

### Settings

| Variable                                                | Default                                           |
| ------------------------------------------------------- | ------------------------------------------------- |
| `STORAGE_DRIVER`                                        | `local`                                           |
| `STORAGE_LOCAL_DIR`                                     | `storage` (resolved against `apps/api`)           |
| `UPLOAD_MAX_BYTES`                                      | 26214400 (25 MiB)                                 |
| `USER_STORAGE_QUOTA_BYTES`                              | 524288000 (500 MiB); must be ≥ `UPLOAD_MAX_BYTES` |
| `UPLOAD_RATE_LIMIT_MAX` / `UPLOAD_RATE_LIMIT_WINDOW_MS` | 60 per 15 minutes                                 |

The API refuses a storage directory with a `public` or `static` folder in its path, and fails at startup if it cannot create the directory. Files are created with mode 0600 and folders with 0700. Document code only sees the `FileStorage` interface (`apps/api/src/storage`); an S3-compatible driver would be one more case in `create-file-storage.ts`.

### Known gaps

- **No virus or malware scanning.** Uploaded PDFs are stored and served back to their owner as they are. A scanner (ClamAV, or one from the storage provider) belongs between storing the file and marking the document usable.
- The quota counts stored file sizes. Chunks (and, later, vectors) are not counted.
- Only local disk storage. Several API instances need shared storage (the S3 driver), and the per-process rate limits need a shared store.
- Uploads are not resumable: a dropped connection starts again from zero. Node's default 5-minute request timeout bounds a slow upload (about 85 KB/s for a 25 MB file).
- A cancel that arrives after the last byte was sent can be too late. The document is then stored anyway; the list refreshes on cancel, so it shows up rather than staying hidden.
- Chrome's PDF viewer shows the blob's random name in its toolbar, and its own save button uses that name. The page's **Download** button uses the real filename.

## Processing

After an upload, a separate **worker process** reads the PDF, extracts its text page by page, cleans it, splits it into chunks and saves them. The web app follows along: lists and the document page poll every 2 seconds while something is queued or processing, and stop when nothing is.

### Statuses

| Status       | Label in the UI     | Means                                                                                       |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------- |
| `PENDING`    | **Queued**          | Uploaded, and its job is waiting for a worker                                               |
| `PROCESSING` | **Extracting text** | A worker is on it (or was, and died: see below)                                             |
| `EXTRACTED`  | **Text extracted**  | Text and chunks are saved, and the embedding job is queued (or waits for a provider)        |
| `EMBEDDING`  | **Embedding**       | A worker is embedding the chunks and storing the vectors ([details](#embedding-a-document)) |
| `READY`      | **Ready**           | Every chunk has a vector in the store, in the recorded embedding space                      |
| `FAILED`     | **Failed**          | With a readable reason. **Retry** queues it again                                           |

A **Ready** document embedded with another provider, model, dimension or input format than the configured one also shows **Needs reindexing** (derived, not stored). It is never searched with the wrong model: see [Keeping PostgreSQL and the vector store consistent](#keeping-postgresql-and-the-vector-store-consistent).

```
upload ──► PENDING ──► PROCESSING ──► EXTRACTED ──► EMBEDDING ──► READY
                           │                            │
                           └──► FAILED ◄────────────────┘
                                  │ retry: to EXTRACTED if its chunks are saved
                                  └──────► (only the missing vectors are embedded), else to PENDING
```

### The job flow

1. The upload transaction inserts the document **and** its job (below).
2. A worker takes the job and _claims_ the document: `PROCESSING`, `processingAttempts + 1`.
3. It reads the file and extracts every page's text in a throwaway child process.
4. If there is almost no text, the PDF is a scan: `FAILED` (OCR is out of scope).
5. Each page is cleaned, then chunked; chunks never cross pages.
6. One transaction locks the document row, deletes any chunks an earlier run left, inserts the new ones, and sets `EXTRACTED` with the page count and the chunking settings.

The queue is [pg-boss](https://github.com/timgit/pg-boss) 12 (MIT, actively maintained, Node 22+): it keeps jobs in a `pgboss` schema in the same PostgreSQL database, so there is no Redis. The rest of the code only sees the small `JobQueue` interface in `apps/api/src/jobs`.

#### A document and its job commit together

The job row is inserted through pg-boss's Prisma adapter **inside the upload's transaction**. Either both exist or neither does: a crash between "insert document" and "queue job" is impossible because there is no "between". A test proves that a rolled-back transaction leaves no job.

The recovery sweep is a second safety net, and it also queues the documents uploaded during Phase 4, which never had jobs.

### Failures, retries and crashes

| What happens                                             | Result                                                                                 |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Corrupt, password-protected or scanned PDF; over a limit | `FAILED` at once with a readable reason. Not retried: the same file fails the same way |
| Temporary fault (database, disk)                         | Retried up to 4 times with exponential backoff (about 15 s, 30 s, 60 s, 120 s)         |
| …and the last retry fails too                            | `FAILED`: "Processing failed several times. Please try again later."                   |
| The worker is killed mid-job                             | Its heartbeat stops; 30 to 90 s later pg-boss retries the job, which claims it again   |
| A file that kills the worker every time                  | After 6 attempts in total, `FAILED`, so it cannot loop forever                         |
| Document deleted while processing                        | The save finds no row and saves nothing; no error                                      |
| Worker stopped (SIGTERM)                                 | Running jobs get `SHUTDOWN_TIMEOUT_MS` to finish; the rest are aborted and retried     |

**Idempotent:** a job that runs twice deletes the first run's chunks in the same transaction that inserts its own, so there is always exactly one set. **One at a time:** the queue's `exclusive` policy allows one queued-or-running job per document (a unique index in pg-boss), so a double-clicked **Retry** queues one run.

**Database down:** the worker and the API's queue wait for it, retrying after 1 s and doubling the wait up to 30 s, so starting before PostgreSQL is fine. Meanwhile any request that needs the database answers 503 `SERVICE_UNAVAILABLE` with `Retry-After: 5`, not a 500.

**Recovery sweep:** every 2 minutes the worker queues documents `PENDING` for over a minute or `PROCESSING` for over 30 minutes. The one-job-per-document rule makes this harmless when a job already exists.

### Extraction

[PDF.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`, Apache-2.0, by Mozilla, the engine of Firefox's PDF viewer) behind a `PdfExtractor` interface. It is pure JavaScript, with no native binaries, and it reports each piece of text with its position. That lets lines and paragraphs be rebuilt from the layout. (Poppler's `pdftotext`, the usual alternative, is GPL and needs a native binary.)

Every PDF is treated as hostile:

- **Its own process.** Each file is parsed in a short-lived child process with its own heap limit (`PDF_WORKER_MEMORY_MB`). A decompression bomb kills that process only. A worker thread was tried first and was not enough: running out of memory in a thread aborted the whole worker.
- **Time limit.** `PDF_EXTRACTION_TIMEOUT_MS`, enforced by `SIGKILL`, so even an infinite loop cannot hold a job.
- **Page and text limits.** `PDF_MAX_PAGES` is checked before any page is read; `PDF_MAX_TEXT_CHARS` stops a file that produces endless text.
- **No scripts.** PDF.js never runs a PDF's JavaScript. XFA forms and font loading are off, and version 6 has no `eval` path at all. The child gets no environment variables (no secrets) and no output streams.

`processingError` holds only fixed, readable messages. Technical details (the reason code, the library's message) go to the logs. **No document text is ever logged:** logs carry ids, page and chunk counts and durations, and Prisma errors are logged by name and code only, because their messages can quote the query's values.

**Scanned PDFs** often still contain a page number or a scanner's stamp, so "no text at all" would miss them. A PDF fails as scanned when it averages fewer than 20 letters, combining marks or digits per page, in any script. A one-page form with very little text also fails this way; there would be nothing worth searching anyway.

### Cleaning

`cleanText` in `packages/ai-core`. Each step changes the user's text, so each is conservative:

| Step                                                                | Could damage                                                                                                                         |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Unicode NFC, ligatures (ﬁ → fi) expanded                            | Nothing visible. NFKC is avoided: it turns "x²" into "x2"                                                                            |
| Drop NUL, control characters, BOM, soft hyphens                     | Nothing visible. Zero-width (non-)joiners stay: Hindi and emoji need them                                                            |
| `infor-⏎mation` → `information`                                     | A real hyphen at a line end, `well-⏎known`, becomes `wellknown`. Only applied between two lowercase letters, so `COVID-⏎19` survives |
| Line breaks inside a paragraph → spaces; all space runs → one space | Poetry, addresses and code lose their line structure                                                                                 |
| Paragraph breaks kept, as one blank line                            | (kept on purpose: the chunker splits there first)                                                                                    |

### Chunking

Hand-written, in `packages/ai-core/src/chunking` (no RAG framework). Each chunk is as large as possible up to the size, and its end is chosen in this order of preference:

1. the end of the page, if the rest fits;
2. a paragraph end, then a sentence end, if the chunk is at least half full;
3. a word end;
4. only for a single word longer than the chunk, a cut between two characters.

Boundaries come from `Intl.Segmenter`, so sentences and words work in Hindi ("।") and other scripts. A cut never splits a character: emoji with skin tones and Devanagari letters with their vowel signs stay whole. The overlap starts at a sentence start when that gives at least half the overlap, otherwise at a word start, never mid-word.

**Chunks never cross pages**, so every chunk has exactly one page number and a citation is always exact. The cost: a sentence that runs over a page break is split into two chunks with no overlap between them, and a page with only a few lines becomes a small chunk with little context.

Each chunk stores its index, page, text, its offsets in the page's cleaned text, its length and its overlap. The document stores the settings used (`{ size, overlap, lengthUnit, version }`). After a settings change, or a new chunker version, old documents can be recognised and reprocessed with **Retry**. Sizes are in **characters** (Unicode code points). Embedding models count **tokens**, about 4 characters of English each and fewer for Hindi, so the length function is a parameter. Phase 6 adds a token estimate that can be passed instead; see [token counting](#token-counting) for why it is an estimate and how the app keeps chunks within the model's limit.

### The learning tool

```bash
pnpm chunk:pdf ~/Downloads/some.pdf --size 500 --overlap 50
pnpm chunk:pdf some.pdf --length tokens --size 250   # estimated tokens (see Token counting) instead of characters
pnpm chunk:pdf some.pdf --page 3 --raw               # page 3's text before and after cleaning
pnpm chunk:pdf some.pdf --stats-only
node apps/api/dist/scripts/chunk-pdf.js some.pdf     # the same, from a production build
```

It runs the same extractor, cleaning and chunker as the worker, with no database, server or `.env`. It prints each chunk with its page and length, the overlap dimmed, and then statistics: chunk count, min, median and max length, and how much text the overlap repeats.

### Processing settings

| Variable                    | Default | Notes                                              |
| --------------------------- | ------- | -------------------------------------------------- |
| `WORKER_CONCURRENCY`        | 2       | Documents per worker process at once (1 to 16)     |
| `CHUNK_SIZE`                | 1000    | Characters; 20 to 100000                           |
| `CHUNK_OVERLAP`             | 150     | Characters; must be smaller than `CHUNK_SIZE`      |
| `PDF_MAX_PAGES`             | 500     |                                                    |
| `PDF_EXTRACTION_TIMEOUT_MS` | 120000  | Per file                                           |
| `PDF_MAX_TEXT_CHARS`        | 5000000 | Per file                                           |
| `PDF_WORKER_MEMORY_MB`      | 512     | Heap of the process parsing one file; at least 192 |

All are validated at startup: the API and the worker refuse to start with, say, an overlap as large as the size.

### Known gaps

- **No OCR**: scanned PDFs fail with a message saying so.
- **Reading order is guessed from positions.** Two-column pages may interleave lines; tables come out as runs of cells; headers, footers and page numbers stay in the text.
- **Sentence detection is rule-based**: "Dr. Smith" can be split after "Dr.".
- **A mixed PDF** (some text pages, some scanned) succeeds; its scanned pages are simply missing.
- **Chunks are sized in characters**, not tokens. Phase 6 checks at startup that the chunk size fits the embedding model ([token counting](#token-counting)).
- **Recovery takes time:** a killed worker's job is retried after 30 to 90 seconds, and a job lost any other way within about 2 minutes (the sweep).
- Changing the chunk settings does not reprocess existing documents by itself.

## Embeddings

The **embedding provider** (Phase 6) is the piece that turns a chunk of text into a vector. Since Phase 7 the worker calls it for every chunk and keeps the vectors in the [vector store](#vector-store). Two command-line tools let you try it on your own sentences and PDFs without the app.

### The ideas, with small numbers

**1. An embedding** is a list of numbers that stands for a text's meaning: 768 numbers for this app's default model. Picture just three, with made-up meanings "animal", "pet" and "vehicle":

| text   | vector              |
| ------ | ------------------- |
| cat    | `[0.9, 0.8, 0.1]`   |
| kitten | `[0.85, 0.75, 0.2]` |
| car    | `[0.1, 0.2, 0.95]`  |

Real dimensions have no labels like these. The model learned them by reading pairs during training: a question with the passage that answers it, a sentence with its paraphrase or translation. Each matching pair was pulled closer together and each random pair pushed apart. Millions of such pairs can only all be satisfied by placing texts by what they mean, so "cat" and "kitten" end up close and "car" far away.

**2. Measuring closeness**, worked by hand on those vectors:

- **Dot product** multiplies matching numbers and adds them up: cat·kitten = 0.9×0.85 + 0.8×0.75 + 0.1×0.2 = 0.765 + 0.6 + 0.02 = **1.385**, and cat·car = 0.09 + 0.16 + 0.095 = **0.345**.
- **Length** (norm) is ‖v‖ = √(sum of squares): ‖cat‖ = √(0.81 + 0.64 + 0.01) = √1.46 = 1.2083, ‖kitten‖ = √1.325 = 1.1511, ‖car‖ = √0.9525 = 0.9760.
- **Cosine similarity** is the dot product divided by both lengths, which leaves only the angle: cat/kitten = 1.385 / (1.2083 × 1.1511) = **0.9958**, cat/car = 0.345 / (1.2083 × 0.9760) = **0.2926**. 1 means the same direction, 0 unrelated, −1 opposite.
- **Euclidean distance** is the straight line between the points: cat to kitten, the differences are (0.05, 0.05, −0.1), so √(0.0025 + 0.0025 + 0.01) = **0.1225**. Cat to car is **1.3124**. Smaller is closer.

All three rank results the same way when every vector has **length 1** (is _normalized_). Then the dot product _is_ the cosine, and distance² = 2 − 2·cosine. After normalizing, cat to kitten is √(2 − 2 × 0.9958) = 0.0918. Without normalizing they can disagree. Take the query `[1, 0, 0]`, a near match `[0.9, 0.1, 0]` (cosine 0.994, dot 0.9) and a long vector 45° away, `[5, 5, 0]` (cosine 0.707, dot 5). The dot product prefers the worse match just because it is longer. **This app normalizes every vector it receives**, so the choice of measure stops mattering. The vector store uses the dot product, which is the cheapest of the three.

**3. Embedding models vs generation models.**

|           | Embedding model                                                           | Generation model (Phase 9)                    |
| --------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| Input     | text                                                                      | text (a prompt)                               |
| Output    | one fixed-size vector                                                     | new text, token by token                      |
| Priced on | input tokens only, e.g. $0.20 per million (gemini-embedding-2, paid tier) | input and output tokens, at a far higher rate |
| Used      | once per chunk at upload, once per question                               | once per answer                               |

For a sense of scale, a 300-page PDF is about 200,000 tokens. Embedding it once costs about 200,000 × $0.20 / 1,000,000 = **$0.04** on gemini-embedding-2's paid tier, and $0.004 with OpenAI's text-embedding-3-small ($0.02 per million). A RAG app needs both kinds of model. Embeddings _find_ the few passages that matter among thousands, cheaply. The generation model _writes_ the answer from those passages. It could not read all thousand chunks for every question, and an embedding model cannot write.

**4. Dimensions** are how many numbers each vector has. More dimensions can hold finer distinctions; fewer are cheaper. Stored as 4-byte floats, a 768-dimension vector takes 3 KB and a 3072-dimension one 12 KB. For 100,000 chunks that is 307 MB against 1.2 GB, and every search compares that many more numbers. Models trained with _Matryoshka_ representation learning (gemini-embedding-2, text-embedding-3-*, EmbeddingGemma) put the most important information first, so a vector can be cut to its first 768 numbers and renormalized for a small loss in quality. Google recommends 768, 1536 or 3072. This app uses **768**.

**5. Vectors from different models can never be compared.** Each model invents its own coordinate system while training. The same "cat" might be `[0.9, 0.8, 0.1]` in model A and `[0.1, −0.7, 0.6]` in model B. Comparing them gives a cosine of 0.9 × 0.1 + 0.8 × (−0.7) + 0.1 × 0.6 = −0.41 (before dividing by the lengths): "unrelated", for the same word. Position 17 in one model means nothing in another, even when the lengths match. The same applies to one model at different dimensions, or with different input formatting. So every provider has an [embedding space id](#embedding-spaces), and the vector store keeps spaces apart: a search names its space and never sees another's vectors.

**6. Questions and documents are embedded differently by some models.** A question ("How do I reset my password?") is short and asks; the passage that answers it ("Open Settings, choose Security, then…") is long and states. These are _asymmetric_ models: trained to bring a question close to its answer, not to other questions like it. To make that work, they need to be told which side a text is on. gemini-embedding-2 and EmbeddingGemma take a prefix (`task: search result | query: …` for questions, `title: none | text: …` for passages). nomic-embed-text uses `search_query:` and `search_document:`. gemini-embedding-001 takes a task type in the request. A question embedded as a document drifts towards other questions. That is why the interface has separate `embedQuery` and `embedDocuments` methods, and why the formatting is part of the embedding space.

### The interface

`packages/ai-core` defines what every provider does. It contains no I/O of its own:

```ts
interface EmbeddingProvider {
  readonly info: EmbeddingModelInfo; // provider, endpoint, model, dimensions, limits, input format
  readonly spaceId: string; // see "Embedding spaces"
  embedDocuments(
    texts: readonly string[],
    options?: { signal?: AbortSignal },
  ): Promise<DocumentEmbeddings>;
  embedQuery(text: string, options?: { signal?: AbortSignal }): Promise<QueryEmbedding>;
}
```

The result holds one unit-length vector per text, in input order; the token `usage` when the provider reports it for every request; and `stats` (requests, retries, our token estimate). Aborting the signal stops waiting, cancels requests in flight and starts no new ones. Failures are an `EmbeddingError` with a `kind` and a `temporary` flag ([below](#errors)).

The package also has the vector maths, written out by hand in `embeddings/vector.ts`: `dotProduct`, `norm`, `normalize`, `cosineSimilarity` and `euclideanDistance`. They throw on vectors of different lengths, empty or all-zero vectors, and NaN or Infinity. `norm` scales before squaring, so very large or very small numbers neither overflow nor vanish.

#### Embedding spaces

`embeddingSpaceId()` names everything that makes vectors incompatible:

```
embedding-space/v1/provider=gemini/endpoint=generativelanguage.googleapis.com/model=gemini-embedding-2/dimensions=768/input=gemini-task-prefix-v1/normalized=l2
```

The endpoint is included because one model name on two servers is not guaranteed to be the same weights. A false "different" costs a re-embedding; a false "same" silently gives wrong answers. `v1` changes if what the client does to vectors (today: normalizing) ever changes.

### Providers

All in `apps/api/src/integrations/embeddings`. Each adapter only speaks its provider's protocol. Everything else is in `embedding-client.ts`, shared by all of them.

| `EMBEDDING_PROVIDER` | Covers                                                                                                                                                                                                                           | Key                           | Default model                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------- |
| `ollama` (default)   | Ollama **on this computer**, through its own API (`POST /api/embed`). Refuses a non-local address and Ollama cloud models, so no text leaves the machine                                                                         | none                          | `qwen3-embedding:0.6b`, 1024            |
| `gemini`             | Google's Gemini API (`models.batchEmbedContents`)                                                                                                                                                                                | required                      | `gemini-embedding-2`, 768 dimensions    |
| `openai-compatible`  | OpenAI, and any server with an OpenAI-style `/v1/embeddings`: Ollama, LM Studio, vLLM                                                                                                                                            | OpenAI: required. Local: none | OpenAI's `text-embedding-3-small`, 1536 |
| `none`               | Embedding off: documents stop at **Text extracted**                                                                                                                                                                              | none                          | (none)                                  |
| `fake`               | **Automated tests only.** Hashes words into a vector: no understanding of meaning ("car" and "automobile" are unrelated; "good" and "not good" are close). Refused unless `NODE_ENV=test`, at startup and again when building it | none                          | `fake-lexical-v1`, 64                   |

**Why Ollama with `qwen3-embedding:0.6b` is the default.** Everything stays on this computer: no key, no account, no cost per token. The model card ([Hugging Face](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), checked 28 December 2026) gives 1024 dimensions ("user-defined output dimensions ranging from 32 to 1024"), a 32K context, more than 100 languages, and one rule: queries get an instruction, documents don't. Ollama's download is 639 MB. Hosted providers (`gemini`, `openai-compatible`) still work, but then your text goes to that company ([below](#what-leaves-your-machine)).

**How the Ollama adapter keeps text whole and local** (`ollama.ts`, following [Ollama's API docs](https://docs.ollama.com/api/embed)):

- **No silent truncation.** `/api/embed` cuts inputs that exceed the context window by default. The adapter sends `truncate: false`, so Ollama "returns an error" instead, and the document fails with "Some passages were too long…" rather than being embedded from a shortened text. The client also checks each chunk's estimated length before sending anything. Ollama's OpenAI-compatible `/v1/embeddings` has neither switch ("The OpenAI API does not have a way of setting the context size"), which is why the native API is used.
- **Context length.** Every request sets `options.num_ctx` to `EMBEDDING_CONTEXT_LENGTH` (default 8,192 tokens, at most the model's 32,768). Startup refuses a `CHUNK_SIZE` that would not fit and prints the context length that would. With the default 1,000-character chunks, even Hindi or Chinese text (about one token per character) fits several times over.
- **The query instruction.** Questions are sent as `Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:<question>`, the model card's own wording; passages are sent as they are. The instruction's exact text is fingerprinted into the [embedding space id](#embedding-spaces) (`input=qwen3-instruct-v1~<hash>`), so editing it re-embeds every document instead of mixing two wordings.
- **Local defaults.** One request at a time, 8 chunks per request, 180 seconds per request: the first request also loads the model into memory.
- **Ollama not running** is a temporary failure: the job waits and retries with backoff, and the worker logs "Ollama is not running at localhost:11434. Start the Ollama app or run `ollama serve`." If it stays down for all retries (about 2.5 hours), the document fails with "Ollama … could not be reached. Start Ollama, then retry", keeping what was already embedded.
- **Model not downloaded:** Ollama answers 404 "model '…' not found". The document fails at once with `Run "ollama pull qwen3-embedding:0.6b" on this computer, then retry`. The worker checks at startup too (`GET /api/tags`, no text sent) and logs the same command. After pulling, `pnpm vectors:reindex --all --apply` re-queues every document at once.
- **Another model before?** Ready documents embedded in a different space (another provider, model, dimensions or instruction) are sent back to embedding automatically by the worker's recovery sweep (every 2 minutes). Meanwhile they show **Needs reindexing** and are never searched with the wrong model.

**Known models.** The app knows each one's dimensions, input limit and formatting (`catalog.ts`, with links to their docs, checked 27 December 2026):

| Model                    | Where           | Dimensions                | Input limit | Formatting                                               |
| ------------------------ | --------------- | ------------------------- | ----------- | -------------------------------------------------------- |
| `gemini-embedding-2`     | Gemini          | 768 (128 to 3072)         | 8,192       | `task: search result \| query:` / `title: none \| text:` |
| `gemini-embedding-001`   | Gemini          | 768 (128 to 3072)         | 2,048       | task types `RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT`      |
| `text-embedding-3-small` | OpenAI          | 1536 (shorter on request) | 8,192       | none                                                     |
| `text-embedding-3-large` | OpenAI          | 3072 (shorter on request) | 8,192       | none                                                     |
| `embeddinggemma`         | Ollama (622 MB) | 768 (128 to 768)          | 2,048       | same prefixes as gemini-embedding-2                      |
| `nomic-embed-text`       | Ollama (274 MB) | 768                       | 2,048       | `search_query:` / `search_document:` (mostly English)    |
| `bge-m3`                 | Ollama (1.2 GB) | 1024                      | 8,192       | none                                                     |
| `qwen3-embedding:0.6b`   | Ollama (639 MB) | 1024 (32 to 1024)         | 32,768      | an instruction before queries only                       |

Any other model works through `openai-compatible` if you give `EMBEDDING_DIMENSIONS` and `EMBEDDING_MAX_INPUT_TOKENS`. It is then embedded without any prefix, so check its model card.

### Setup A: Gemini (hosted, with an API key)

1. Sign in at https://aistudio.google.com/apikey and create an API key.
2. Add to the root `.env` (never `apps/web/.env.local`):
   ```bash
   EMBEDDING_PROVIDER=gemini
   EMBEDDING_API_KEY=your-key
   ```
3. Run `pnpm embed:compare`. It prints a similarity table, and the tokens and time it took.
4. Optionally, `EMBEDDING_LIVE_TEST=1 pnpm test:embeddings:live` runs the provider contract against the real API. It sends a few short test sentences.

The key is read only by the API process, sent only in the `x-goog-api-key` header (never in a URL), redacted from logs, and replaced in any error message that quotes it. `.env` is git-ignored.

### Setup B: Ollama (the default: free and local)

1. Install Ollama from https://ollama.com/download (on macOS, the app or `brew install ollama`). The app starts the server; otherwise run `ollama serve`.
2. Download the model (about 640 MB):
   ```bash
   ollama pull qwen3-embedding:0.6b
   ```
3. Check that it answers (this sends the word "hello" to your own computer only):
   ```bash
   curl http://localhost:11434/api/embed -d '{"model":"qwen3-embedding:0.6b","input":["hello"],"truncate":false}'
   ```
4. Nothing to add to `.env`: Ollama on `localhost:11434` with this model is the default.
5. Run `pnpm embed:compare`.

To use another local model, set `EMBEDDING_MODEL` (for example `bge-m3` or `embeddinggemma`); its known limits and prefixes apply. Ollama cloud models (`…:cloud`, `…-cloud`) are refused, because they run on ollama.com.

### What leaves your machine

Embedding sends the **full text** of every chunk and question to the provider. Nothing else from the app is sent: no filenames, user IDs or other documents.

| Provider                  | Text goes to                       | What the provider does with it                                                                                                                                                                                        |
| ------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gemini, free tier         | Google                             | Used "to provide, improve, and develop Google products and services and machine learning technologies"; human reviewers may read it. [Terms, unpaid services](https://ai.google.dev/gemini-api/terms#data-use-unpaid) |
| Gemini, paid tier         | Google                             | Not used to improve products. Paid means a key from a Cloud project with billing turned on. [Terms, paid services](https://ai.google.dev/gemini-api/terms#data-use-paid)                                              |
| OpenAI                    | OpenAI                             | Not used for training unless you opt in; kept up to 30 days for abuse monitoring. [Your data](https://platform.openai.com/docs/guides/your-data)                                                                      |
| Ollama on `localhost`     | nowhere: it stays on your computer | "We don't see your prompts or data when you run locally." Ollama's _cloud_ models are different: avoid them for private documents. [Privacy policy](https://ollama.com/privacy)                                       |
| Another compatible server | that server                        | Its own terms. The API refuses to send a key over plain `http://` to anything but `localhost`                                                                                                                         |

Both learning tools print a warning that names the destination before sending anything. **Do not put confidential documents through Gemini's free tier.**

### Reliability

Built once, in `embedding-client.ts`, and used by every provider:

| Concern        | What happens                                                                                                                                                                                                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batching       | Texts are grouped in order into as few requests as both limits allow: `EMBEDDING_BATCH_SIZE` texts, and the model's tokens per request (OpenAI: 300,000). Gemini and Ollama do not document a token limit, so the app caps requests at 100,000. Less the safety margin, both cases |
| Over-long text | Measured **before** sending. A text over the limit fails with `input_too_long`, naming its position, and **no request is made** for any of the texts. A provider never gets the chance to truncate it                                                                              |
| Empty text     | Refused before sending (`invalid_request`)                                                                                                                                                                                                                                         |
| Timeouts       | `EMBEDDING_TIMEOUT_MS` per request. Each retry gets its own                                                                                                                                                                                                                        |
| Concurrency    | At most `EMBEDDING_CONCURRENCY` requests in flight per provider instance, across all calls                                                                                                                                                                                         |
| Retries        | **Only** for rate limits (429) and server errors (5xx), up to `EMBEDDING_MAX_RETRIES`. Backoff starts at 500 ms and doubles up to 30 s; the jitter waits between half and all of that, so workers that failed together do not retry together                                       |
| Retry-After    | Honoured: `retry-after-ms` (OpenAI), `Retry-After` in seconds or as a date, Gemini's `RetryInfo.retryDelay`. A wait over 60 s fails now as temporary and leaves the retry to the job system                                                                                        |
| No retry       | Bad key, invalid request, exhausted quota (Gemini's daily quota, OpenAI's `insufficient_quota` and billing errors, HTTP 402), over-long input, invalid response. Timeouts and network errors are not retried in-process either, but are _temporary_ for the job system             |
| Validation     | Every response: the count, OpenAI's `index` order (each index exactly once), the dimensions, finite numbers, not all zeros. Then every vector is normalized                                                                                                                        |
| Cancellation   | Through the signal. One failed batch cancels the others; the caller gets the first error                                                                                                                                                                                           |
| Redirects      | Refused, so a key is never forwarded to another host                                                                                                                                                                                                                               |
| Logs           | Per batch: provider, model, kind (document or query), batch size, estimated and reported tokens, latency, retries. **Never text, vectors or keys.** A provider error that quotes the input is withheld (_"it quoted the input"_) and a key in it is replaced                       |

#### Errors

| `kind`             | Temporary | Example                                 |
| ------------------ | --------- | --------------------------------------- |
| `rate_limited`     | yes       | 429, per-minute limit                   |
| `server_error`     | yes       | 500, 503                                |
| `timeout`          | yes       | no answer within `EMBEDDING_TIMEOUT_MS` |
| `network`          | yes       | connection refused, DNS failure         |
| `cancelled`        | yes       | shutdown: run the job again             |
| `quota_exhausted`  | no        | daily quota, billing, 402               |
| `authentication`   | no        | wrong or missing key (Gemini sends 400) |
| `invalid_request`  | no        | unknown model, empty text               |
| `input_too_long`   | no        | over the model's limit                  |
| `invalid_response` | no        | wrong dimensions, malformed JSON        |

`isTemporaryEmbeddingError(error)` is what the embedding job uses: temporary means throw, so the queue retries later; permanent means mark the document `FAILED`.

### Token counting

Models limit input in **tokens**, and each counts them with its own tokenizer. Google publishes no offline Gemini tokenizer, and every Ollama model has its own. So the app **estimates**, deliberately on the high side (`packages/ai-core/src/text/tokens.ts`):

| Piece                           | Counted as  |
| ------------------------------- | ----------- |
| a word of ASCII letters         | ⌈letters/4⌉ |
| each digit or ASCII punctuation | 1           |
| a single space                  | 0           |
| any other run of whitespace     | 1           |
| any other character (é, न, 字)  | 1 each      |
| characters such as emoji        | 2 each      |

English comes out about 15% above real counts. Hindi and most other scripts count as one token per character: well above Gemini's count, and close to OpenAI's. On top of the estimate, a text may use only **90%** of the model's limit with Gemini, which refuses over-long input anyway. With every other provider it gets **80%**, because nothing else stops truncation: Ollama's own API truncates by default, and its `/v1` endpoint does not document what it does. When the provider reports a higher count than the estimate, the client logs it.

The estimate is also a [chunker length measure](#chunking) (`tokenEstimate`), and `pnpm chunk:pdf --length tokens` now uses it.

The chunks themselves are still measured in **characters** (`CHUNK_SIZE`). At startup, the API and the worker check that a chunk of `CHUNK_SIZE` non-Latin characters, at one token each, plus the document prefix, fits the configured model. If it does not, they log a warning with the largest size that fits. With `embeddinggemma`, for example, 2,048 tokens less 20% leaves 1,638; less the 7-token prefix, 1,631 characters.

### Embedding settings

| Variable                     | Default                                        | Notes                                                                         |
| ---------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `EMBEDDING_PROVIDER`         | `ollama`                                       | `ollama`, `gemini`, `openai-compatible`, `none` (off), or `fake` (tests only) |
| `EMBEDDING_API_KEY`          | none                                           | Required for Gemini and OpenAI; refused for Ollama                            |
| `EMBEDDING_MODEL`            | `qwen3-embedding:0.6b` (Ollama)                | Gemini: `gemini-embedding-2`; OpenAI: `text-embedding-3-small`                |
| `EMBEDDING_DIMENSIONS`       | the model's default                            | Within the model's range (32 to 1024 for Qwen3); required for unknown models  |
| `EMBEDDING_BASE_URL`         | `http://localhost:11434` for Ollama            | Ollama must be on this computer; not its `/v1` address                        |
| `EMBEDDING_CONTEXT_LENGTH`   | 8192 (Ollama only)                             | `num_ctx` per request, up to the model's 32,768; must fit `CHUNK_SIZE`        |
| `EMBEDDING_MAX_INPUT_TOKENS` | the model's limit (Ollama: the context length) | May only lower it; required for unknown models                                |
| `EMBEDDING_BATCH_SIZE`       | 8 for Ollama, 100 for hosted                   | Gemini at most 100, OpenAI 2,048                                              |
| `EMBEDDING_CONCURRENCY`      | 1 for Ollama, 2 for hosted                     | 1 to 16                                                                       |
| `EMBEDDING_TIMEOUT_MS`       | 180000 for Ollama, 30000 for hosted            | 1,000 to 600,000                                                              |
| `EMBEDDING_MAX_RETRIES`      | 4                                              | 0 to 10                                                                       |

All are optional: with nothing set, Ollama on this computer embeds with `qwen3-embedding:0.6b`. `EMBEDDING_PROVIDER=none` turns embedding off: the worker still extracts documents but leaves them at **Text extracted**, and embeds them once a provider is set (the recovery sweep queues them). The API and the worker validate these at startup, require only what the provider needs, and list every problem without echoing any value. An empty value (`EMBEDDING_MODEL=`) counts as unset.

### The learning tools

Neither needs a database, a server or a login: only the `.env` settings above. Both print, before sending, a warning that names where the text goes, and afterwards the tokens (reported and estimated), requests, retries and time.

```bash
pnpm embed:compare                           # built-in sentences: paraphrases, unrelated, opposites, English/Hindi
pnpm embed:compare --file my-sentences.txt   # one sentence per line, # for comments
pnpm embed:search ~/Downloads/some.pdf "What is the refund policy?"
pnpm embed:search some.pdf "question" --top 10 --size 800 --overlap 100
node apps/api/dist/scripts/embed-compare.js  # the same, from a production build
```

`embed:compare` prints a cosine similarity table for all the sentences, then the pairs worth comparing: two paraphrases, a translation, opposite meanings, two unrelated pairs. Each pair shows its rank among all pairs. Things to look for:

- **Paraphrases** share almost no words ("The cat sat on the mat." / "A kitten was resting on the rug.") and should still rank near the top. That is meaning, not word overlap.
- **Opposites** ("wonderful" / "terrible" film) usually score _high_: they are about the same thing. Embeddings measure topic far more than truth or sentiment, a known limitation of search by similarity.
- **The translation pair** should score well above the unrelated pairs if the model is multilingual. `nomic-embed-text`, trained mostly on English, may not manage it.
- **Absolute numbers differ by model.** Some put unrelated text at 0.1, others at 0.5, so compare pairs with each other, never with a fixed threshold.

`embed:search` runs the Phase 5 extraction, cleaning and chunking on one PDF, embeds every chunk and the question in memory, and prints the closest chunks with their scores, pages and chunk numbers, then the best, median and worst scores. By default it refuses a PDF of over 300 chunks (`--max-chunks`), to limit what it sends and spends.

### Tests

| What                                                                                                                                                                                                                                                                  | Where                                                                                                 | In `pnpm check`                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Vector maths, including invalid input                                                                                                                                                                                                                                 | `packages/ai-core/src/embeddings/vector.test.ts`                                                      | yes                                                       |
| Space ids, batching, validation, error kinds, token estimate                                                                                                                                                                                                          | `packages/ai-core/src/embeddings/embeddings.test.ts`, `text/tokens.test.ts`                           | yes                                                       |
| The provider contract: every provider must pass it                                                                                                                                                                                                                    | `provider-contract.ts`, run by `contract.test.ts` for the fake, Gemini and OpenAI-compatible adapters | yes                                                       |
| Both adapters against a local fake HTTP server: success, batching by count and tokens, order, rate limit, Retry-After, server errors, timeout, bad key, quota, wrong dimensions, malformed responses, cancellation, network failure; no key or text in logs or errors | `adapters.test.ts`                                                                                    | yes                                                       |
| Configuration, and the fake refused outside tests                                                                                                                                                                                                                     | `config.test.ts`, `fake.test.ts`                                                                      | yes                                                       |
| The contract against the real configured provider                                                                                                                                                                                                                     | `embeddings.live.test.ts`                                                                             | **no**: `EMBEDDING_LIVE_TEST=1 pnpm test:embeddings:live` |

`pnpm check` needs no network and no key: every adapter test talks to a server on `127.0.0.1` started by the test.

### Known gaps

- **Gemini was not tested live** during Phase 6, because no key was available. The request follows Google's current REST reference (options nested in `embedContentConfig`), and an invalid key and quota errors are classified from Google's documented error format. Run the live test once with your key to confirm both.
- Gemini's per-request limits (100 texts, 100,000 tokens) are conservative caps chosen by the app: the current docs do not state them. Ollama's are the app's own too.
- Token counts are estimates (above). OpenAI's own tokenizer could make counts exact for OpenAI models; it is not used, to keep one rule for every provider.
- Ollama's `/v1/embeddings` truncation behaviour is undocumented. Only the app's 80% margin guards against it.
- Concurrency is limited per process. Several workers share the provider's rate limit only through retries.
- Usage and cost are logged, not stored.

## Vector store

Phase 7 stores one vector per chunk and finishes the pipeline: after chunking, the worker embeds the chunks, stores the vectors, and marks the document **Ready**. The vector store is an interface ([`packages/ai-core/src/vector-store`](packages/ai-core/src/vector-store/vector-store.ts)) with two implementations in `apps/api/src/integrations/vector-store`: an in-memory one for tests, and a local SQLite file for development. No real vector database is chosen: [docs/adding-a-vector-store.md](docs/adding-a-vector-store.md) explains how to add one and what to compare.

### The ideas, with small numbers

**1. What a vector database does that a normal index doesn't.** A B-tree index answers "which rows have `filename = 'report.pdf'`" or "`created_at` between two dates": exact values, or ranges along one dimension. A vector search asks "which of these 768-number lists point most nearly the same way as this one?". Take three 2-D chunk vectors, `A = [0.9, 0.1]`, `B = [0.1, 0.9]` and `C = [0.7, 0.7]`, and the query `q = [1, 0]`. Their cosines with `q` are 0.99, 0.11 and 0.71, so the order is A, C, B. No ordering of the rows by one column gives that, and it changes with every question. A vector database stores the lists, computes these scores quickly over millions of rows, filters them (by user, by document), and keeps them in step with inserts and deletes.

**2. Exact versus approximate (ANN) search.** _Exact_ search scores the query against every vector: perfect recall, and time grows with the count. With 100,000 chunks of 768 dimensions that is 76.8 million multiplications per question. Memory is the vectors themselves: 100,000 × 768 × 4 bytes ≈ 307 MB as 32-bit floats. _Approximate_ nearest-neighbour (ANN) indexes skip most vectors. They answer in about logarithmic time but may miss a true neighbour: _recall_ is the share of the true top-K they return, typically tuned to 95–99%. The index also costs memory on top of the vectors. The common one is **HNSW** (Hierarchical Navigable Small World), a graph with layers:

```
layer 2:   A ─────────────── K                 few nodes, long links: jump across the space
layer 1:   A ───── F ─────── K ───── P
layer 0:   A ─ B ─ F ─ G ─ H ─ K ─ M ─ P ─ Q    every vector, linked to its near neighbours
```

A search enters at the top, walks greedily towards the query, drops a layer, and repeats. At the bottom it explores the neighbourhood (`ef_search` candidates) and returns the best K. More links (`m`) and candidates mean better recall, more memory and slower searches. This app's local store is **exact**, so you can read every step.

**3. Filtering by user: before or after the search.** Ann asks a question; the closest chunk in the whole store is Bob's (score 0.95), and Ann's best is 0.80. With _post-filtering_ (search the global top-5, then drop other users' chunks), Bob's chunks can fill all five places and Ann gets fewer than five results, possibly none. With _pre-filtering_ (only Ann's vectors are candidates), she always gets her own top-5. It is also the safer design, because other users' vectors never take part. ANN indexes make pre-filtering hard, since the graph links cross users. Real databases offer filtered HNSW, iterative scans or one partition per tenant. This app filters by user and embedding space **before** scoring: in SQL (`WHERE user_id = ? AND space = ?`) in the SQLite store. The interface makes `userId` and `embeddingSpace` required, so a search without them does not type-check, and an empty value is rejected at run time. An empty document list returns nothing, not everything.

**4. Top-K and thresholds.** Top-K takes the K best matches, however weak they are: ask about volcanoes in a cookbook and you still get 5 chunks. A minimum score drops matches below a cut-off. That cut-off is model-specific. One model scores related passages around 0.8 and unrelated ones around 0.5. Another (an older OpenAI model is a known example) scores almost everything between 0.7 and 0.9. Shortening the vectors or changing the input format moves the scores too. So a threshold tuned for one model can return everything, or nothing, after a model change. The interface takes `topK` (default 5, at most 100) and an optional `minScore`. Phase 8 will choose values by measuring with the real model (`pnpm vectors:search` prints the scores). Scores are always **cosine similarity, −1 to 1, higher is closer**, and ties are ordered by chunk ID so results are stable. An adapter whose database returns a distance must convert it (for example, similarity = 1 − cosine distance).

**5. Why PostgreSQL and the vector store drift apart, and how this design recovers.** They are two systems without a shared transaction. A worker can store 40 of 100 vectors and die. A user can delete a document while its vectors are being written. The vector store can be down when a delete happens. Or the model can change, so old vectors belong to another space. The rules:

- **PostgreSQL is the truth** about documents, chunks and statuses. The vector store is derived and can be rebuilt (`pnpm vectors:reindex`).
- **READY is set last**, in a transaction that locks the row and checks the chunks are unchanged, after the store has confirmed every vector. A document is never Ready with missing vectors.
- **Writes are idempotent** (upsert by chunk ID and space), so a retry repeats nothing harmful. Stale vectors (old chunk IDs, other spaces) are deleted at the start of each run.
- **A delete queues a cleanup job in its own transaction.** The document disappears for the user at once, even if the vector store is down. The job retries for hours, and an **orphan sweep** every 30 minutes removes vectors whose document no longer exists.
- **A space mismatch means "needs reindex"**, never a silent search: Ready documents record their `embedding_space`, and the search tool searches only documents in the configured one.
- **`pnpm vectors:check`** reports any drift that is left.

### The interface

```ts
interface VectorStore {
  upsert(records: VectorRecord[], options?): Promise<void>; // idempotent, all or nothing
  search(query: VectorQuery, options?): Promise<VectorMatch[]>; // userId and embeddingSpace required
  deleteByDocument(documentId, options?): Promise<number>; // optionally keeping current chunks
  listByDocument(documentId, options?): Promise<StoredVectorKey[]>; // keys only
  listDocumentIds(options?): Promise<string[]>; // for the consistency check
  close(): Promise<void>;
}
// VectorRecord: { chunkId, documentId, userId, embeddingSpace, vector }. No chunk text.
// VectorQuery:  { userId, embeddingSpace, vector, documentIds?, topK?, minScore? }
// VectorMatch:  { chunkId, documentId, score }  (cosine similarity, higher is closer)
```

Every call takes an optional `signal` for cancellation. Errors are `VectorStoreError`, of kind `invalid_input`, `dimension_mismatch`, `unavailable`, `cancelled` or `closed`. Only `unavailable` and `cancelled` are temporary (retried). Each embedding space fixes its dimensions with its first vector, and a vector or query of another length is rejected. The shared checks (`checkRecords`, `checkQuery`, `TopK`) live in ai-core, so every adapter validates the same way. No database-specific type appears in the interface.

### The local store (SQLite)

`VECTOR_STORE=sqlite`, the default, keeps vectors in one file, by default `apps/api/storage/vectors/vectors.sqlite` (git ignores it). It uses Node's built-in [`node:sqlite`](https://nodejs.org/api/sqlite.html), so there is nothing to install or compile, on macOS, Linux and Windows alike. The supported Node versions (22.18+, 24.11+) have it without a flag. Node 24.12 prints `ExperimentalWarning: SQLite is an experimental feature` once per process. The API is stable enough for a development store and is marked "release candidate" from Node 24.15 and 25.7.

- **Search is exact and readable:** `SELECT` the user's vectors in the space, decode each 32-bit float blob, score it with the Phase 6 `dotProduct` (vectors are normalized), and keep the best K. See [`sqlite-vector-store.ts`](apps/api/src/integrations/vector-store/sqlite-vector-store.ts).
- **Two processes at once:** the worker writes while the API (searches) and the commands read. The file uses SQLite's WAL journal, so readers don't block the writer. Writes take a lock with a 5-second busy timeout, and opening retries if another process is setting the file up. A test runs two processes writing and searching the same new file at the same moment.
- **Local disk only:** WAL needs every process on the same machine; it [does not work over a network filesystem](https://sqlite.org/wal.html). Don't put the file on a network drive or a synced folder.

**Measured on this Mac (Apple Silicon, Node 24.12), 768 dimensions, one user's vectors, exact search:**

| Vectors of that user | Write all | One search |
| -------------------- | --------- | ---------- |
| 1,000                | 0.1 s     | 14 ms      |
| 10,000               | 0.5 s     | 134 ms     |
| 50,000               | 2.6 s     | 711 ms     |

Search time grows linearly, at about 14 ms per 1,000 vectors. A 100-page PDF makes roughly 300–500 chunks at the default chunk size, so one user with a few dozen documents stays well under 100 ms. Beyond about **20,000 vectors per user** a search takes a quarter of a second or more, which is the point to move to a real vector database with an ANN index. Other limits: one machine only, so no scaling out. Each search reads every vector of the user into memory one at a time. There is no index on the vectors themselves.

**Known caveat:** the SQLite bundled with Node 24.12 is 3.50.4. SQLite's WAL page describes a rare WAL-reset bug in versions 3.7.0 to 3.51.2, fixed in 3.51.3. That is acceptable for a development store whose contents can be rebuilt with `pnpm vectors:reindex --all --force --apply`; it is one more reason not to use it in production. `VECTOR_STORE=memory` is refused unless `NODE_ENV=test`, and the API and worker warn when the SQLite store runs with `NODE_ENV=production`.

### Embedding a document

The worker's `embed-document` job ([`document-embedder.ts`](apps/api/src/processing/document-embedder.ts)) is queued by the extraction transaction itself:

1. Claim the document: `EXTRACTED` or `EMBEDDING` → `EMBEDDING`, attempts + 1.
2. Load its chunks from PostgreSQL. Delete stored vectors that match no current chunk or come from another space. List what is already stored.
3. Embed only the **missing** chunks, 64 at a time, storing each group before the next. Between groups, check the document still exists: if it was deleted, stop and delete what was stored.
4. Confirm every chunk has a vector, then set `READY` with `embedding_space` and `embedded_at` in a locked transaction. If the document vanished just before, delete the vectors.

| What happens                                        | Result                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Rate limit, provider 5xx/timeout, store unavailable | Retried with backoff: 30 s, 1, 2, 4… up to 30 min, 10 times (about 2.5 h in all). Stored vectors are kept |
| …last retry fails, but this run stored vectors      | Stays `EMBEDDING`; the recovery sweep queues it again after 45 minutes without progress                   |
| …last retry fails and nothing was stored            | `FAILED`: "The embedding service was unavailable…". **Retry** embeds only what is missing                 |
| Quota used up                                       | `FAILED` at once ("quota is used up… only the rest will be sent"), vectors kept                           |
| Input too long for the model                        | `FAILED`, and the chunks are deleted, so **Retry** re-extracts with the current `CHUNK_SIZE`              |
| Bad key, bad request, invalid response              | `FAILED`: "a configuration problem on the server"                                                         |
| Worker crashes every time                           | After 12 runs without progress, `FAILED`                                                                  |

One document is embedded at a time per worker. Attempts count runs since the last progress, so a large document that keeps hitting temporary failures (a busy laptop, a provider's rate limit) is not failed while it keeps moving. The recovery sweep also queues documents left at `EXTRACTED` by earlier phases (or while no provider was configured) once the worker has a provider.

### Keeping PostgreSQL and the vector store consistent

See idea 5 above for the rules. Three jobs and two sweeps carry them out:

| Mechanism                             | When               | Does                                                                 |
| ------------------------------------- | ------------------ | -------------------------------------------------------------------- |
| `process-document` → `embed-document` | Upload; extraction | Queued in the same transaction as the row change                     |
| `delete-document-vectors`             | Document deleted   | Removes its vectors; retries for about 14 hours if the store is down |
| Recovery sweep (every 2 min)          | Always             | Requeues stuck `PENDING`/`PROCESSING`, and `EXTRACTED`/`EMBEDDING`   |
| Orphan sweep (every 30 min)           | Always             | Deletes vectors whose document is gone                               |

### Reindex and check

```bash
pnpm vectors:reindex --all                  # dry run: documents, chunks, ~tokens to send
pnpm vectors:reindex --document <id>        # one document
pnpm vectors:reindex --all --apply          # queue the work; the worker embeds what is missing
pnpm vectors:reindex --all --force --apply  # delete and re-embed everything
pnpm vectors:check                          # missing, stale and orphaned vectors; needs-reindex
pnpm vectors:check --apply                  # also delete orphaned and stale vectors
```

The reindex dry run counts only the chunks without a vector in the configured space, with the provider's input formatting included in the token estimate. Documents being extracted or embedded are skipped. `--apply` sets each document back to **Text extracted** and queues its job in one transaction. Missing vectors are never "fixed" by `check`: they need a reindex.

### The search tool

```bash
pnpm vectors:search --user ann@example.com "How long is the warranty?" [--document <id> …] [--top 5] [--min-score 0.3]
```

It runs the same [retrieval](#retrieval) as the Search page, through the same search service: the user's Ready documents in the configured space, the minimum score, neighbouring chunks joined, the token budget. It prints each passage's score, file, page and chunks, a preview, the documents it could not search and why, and the timings. `--top` and `--min-score` override `RETRIEVAL_TOP_K` and the minimum score for one run, so you can see what a different setting would return. The question is sent to the provider; the tool says so before sending.

### Settings

| Variable            | Default                          | Meaning                                                          |
| ------------------- | -------------------------------- | ---------------------------------------------------------------- |
| `VECTOR_STORE`      | `sqlite`                         | `sqlite` (local file) or `memory` (tests only)                   |
| `VECTOR_STORE_PATH` | `storage/vectors/vectors.sqlite` | The SQLite file, relative to `apps/api`; keep it on a local disk |

### Tests

- One **contract suite** ([`vector-store-contract.ts`](apps/api/src/integrations/vector-store/vector-store-contract.ts)) runs against both stores: insert, replace, order, ties, top-K, minimum score, document filter, empty filter, user isolation (Bob's exact match never reaches Ann, even by Bob's document ID), delete, wrong dimensions, separate spaces, cancellation, close, and persistence across a reopen (SQLite). A new adapter runs the same suite.
- Two processes writing and searching one SQLite file at once.
- Embedder (`pnpm test:db`): full success, failure halfway then a retry that sends only the missing chunks, rate limits with progress, every permanent error, running twice, re-extraction, a model change, deletion during embedding and just before Ready, the store offline, cleanup and the orphan sweep, the recovery sweep, and the whole pipeline through the real queue with SQLite.
- Reindex and check, against the test database.
- Browser: upload a PDF, watch it become Ready, check its vectors in the SQLite file, delete it and see the vectors go.

All of these use the fake embedding provider: offline, no key.

### Known gaps

- **Ollama's over-long-input error** with `truncate: false` is documented ("returns an error") but its status code and wording are not. Ollama 0.40.26 answers `400 {"error":"the input length exceeds the context length"}` (checked on 2026-12-28; with truncation left on, the same input came back 200 OK cut to 511 tokens). The adapter recognizes the error by its message at any status, in case a later version changes it, and the client's own length check usually stops such a chunk before sending.
- Phase 7 itself was tested only with the fake provider (scores from it mean nothing: it hashes words). The pipeline and search have since run against Ollama with `qwen3-embedding:0.6b` (see [Retrieval](#retrieval)).
- The local store is exact and single-machine (above). There is no ANN index.
- Reindexing is an operator command, not a button.
- A reindex with `--force` deletes vectors before queueing. If the queue fails in between, the document stays Ready with missing vectors until the next reindex. `vectors:check` reports it.

## Retrieval

Phase 8 turns a question into the passages of the user's documents that best match it. Nothing writes an answer yet (Phase 9): the **Search** page and `pnpm vectors:search` show the passages themselves, with file, page and score.

### The steps

[`retrieve()`](packages/ai-core/src/retrieval/retrieve.ts) in `packages/ai-core` does the work, with no I/O of its own. The API's [search service](apps/api/src/modules/search/search.service.ts) gives it the provider, the vector store and a chunk source, and the command-line tool uses the same service.

1. **Pick the documents.** The service takes the user's documents (or the ones asked for) and keeps those that are Ready **and** embedded in the configured space. The others are listed in the response as `processing`, `failed` or `needs_reindex`, never searched. When none are left, the provider is not called.
2. **Embed the question,** with the model's query instruction (qwen3: `Instruct: … Query:`). Documents were embedded without it, as the model card says.
3. **Search** the user's vectors in that space: the best `RETRIEVAL_TOP_K` chunks (default 5).
4. **Drop weak matches,** below the [minimum score](#choosing-the-minimum-score).
5. **Load their text** from PostgreSQL, scoped to the user again. A match whose chunk is gone (deleted meanwhile) is left out.
6. **Join neighbours.** Chunks of the same page whose text overlaps or touches become one passage. The join is exact: chunk text is `pageText.slice(start, end)`, so the next chunk adds only what comes after the current end, and the 150-character overlap is not shown twice. Chunks with a gap between them stay separate, because the gap's text isn't stored and guessing it could invent content. A passage's score is its best chunk's.
7. **Fit the budget.** Whole passages, best first, up to `RETRIEVAL_MAX_CONTEXT_TOKENS` (default 3,000 estimated tokens). One that doesn't fit is skipped and a smaller one may still go in. Passages are never cut. This matters in Phase 9, when the passages go into the model's prompt.

### `POST /api/search`

Signed in (Bearer token). POST rather than GET, so the question never appears in a URL, browser history or access log; the server log records counts, scores and timings, never the question.

```json
{ "question": "can I keep a dog?", "documentIds": ["…"], "topK": 5 }
```

`documentIds` (1 to 100) and `topK` (1 to 20) are optional. The answer:

```json
{
  "status": "ok",
  "passages": [
    {
      "documentId": "…",
      "filename": "flat-lease.pdf",
      "pageNumber": 4,
      "chunkIds": ["…"],
      "firstChunkIndex": 3,
      "lastChunkIndex": 3,
      "text": "Pets and alterations. The tenant may keep one cat or one small dog …",
      "score": 0.475
    }
  ],
  "searchedDocuments": 2,
  "notSearched": [],
  "minScore": 0.33,
  "bestScore": 0.475,
  "timings": { "embeddingMs": 41, "searchMs": 1, "totalMs": 44 }
}
```

`status` is `ok`, `no_relevant_matches` (documents were searched but nothing reached the minimum; `bestScore` says how close the best came) or `no_documents` (nothing could be searched). A document ID that is missing or someone else's answers 404 for the whole request, the same way for both. If the browser goes away mid-search, the search stops and its HTTP request to Ollama is aborted.

| Problem                         | Status | What the user sees                                                |
| ------------------------------- | ------ | ----------------------------------------------------------------- |
| Ollama not running              | 503    | Start the Ollama app (or `ollama serve`), then try again          |
| Model not downloaded            | 503    | The exact `ollama pull qwen3-embedding:0.6b` command              |
| Provider busy or rate-limited   | 503    | Try again in a moment                                             |
| Question too long for the model | 400    | Shorten it                                                        |
| Key, quota or other config      | 503    | A configuration problem: the details go to the server log only    |
| Vector store busy (locked)      | 503    | Try again in a moment                                             |
| `EMBEDDING_PROVIDER=none`       | 503    | Search is off                                                     |
| Too many searches               | 429    | `SEARCH_RATE_LIMIT_MAX` per user per window (default 30 a minute) |

The API now opens the embedding provider and the vector store itself (the worker still does all document embedding). Both processes use the same SQLite file; WAL lets the API read while the worker writes.

### Choosing the minimum score

Top K always returns K chunks, however unrelated: ask about the World Cup and you would get your lease. A minimum score drops them, but the right value depends on the model, so it was **measured**, with `pnpm retrieval:calibrate`. That command chunks four short documents (coffee, a lease, a bike manual, a travel policy) with the app's chunker, embeds them and 62 questions with the configured model, and prints every score. Measured on 2026-12-28 with `qwen3-embedding:0.6b` (Ollama 0.40.26, Q8_0, 1024 dimensions):

| Questions                                                                  | Count | Scores          |
| -------------------------------------------------------------------------- | ----- | --------------- |
| Answerable: the right page's score                                         | 34    | 0.365 to 0.765  |
| Unrelated to every document ("capital of Australia")                       | 16    | 0.139 to 0.311  |
| Same subject, not answered ("how to change a car tyre" vs the bike manual) | 10    | 0.278 to 0.702  |
| About the whole document ("summarise the main points")                     | 2     | 0.227 and 0.241 |

The right page ranked first for 33 of the 34 answerable questions; the miss ("is wine with dinner covered?", where the page says "alcohol is not reimbursed") still scored 0.365, behind another page at 0.382. **The minimum is 0.33**: halfway between 0.311 and 0.365, rounded down, because an extra weak passage costs less than a missed right one. It is in the model catalog ([`catalog.ts`](apps/api/src/integrations/embeddings/catalog.ts)) and applies only to this model at its full 1024 dimensions. Shortened vectors (`EMBEDDING_DIMENSIONS`) and every other model have no minimum until measured: the API then logs a warning at startup and returns the top K as they are. `RETRIEVAL_MIN_SCORE` overrides it either way.

What it cannot do, seen in the table:

- **Near misses get through.** An embedding measures topic, not whether a passage answers the question: "how to change a car tyre" scores 0.70 against the bike manual's flat-tyre page. Saying "the documents don't answer that" is the language model's job in Phase 9.
- **Whole-document questions find nothing.** "What is this document about?" is not close to any one passage. The Search page says so. Summaries need a different approach than retrieval.
- **The margin is narrow** (0.311 against 0.365) and the set is small and written by hand. If right passages go missing on your documents, lower `RETRIEVAL_MIN_SCORE`. If unrelated ones show up, raise it. Run `pnpm vectors:search --min-score X` to try a value first.

Measured through the API on the same machine: with the model loaded, one search took 26 to 44 ms in total, of which embedding the question 25 to 41 ms and the SQLite search 0 to 1 ms. The first search after Ollama unloads the model (after 5 idle minutes, by default) waits for it to load again; the Search page says it can take a few seconds.

### The Search page

`/search` in the web app: a question box, the passages best first with file, page and score, and a link that opens the PDF at that page (`/documents/<id>?page=N`, passed to the browser's PDF viewer as `#page=N`). A Ready document's page has **Search this document**, which limits the search to it (`/search?document=<id>`). It says plainly when nothing matched, when nothing can be searched yet, and why particular documents were skipped. Scores show three decimals: compare them within one search, not across searches.

### Retrieval settings

| Variable                       | Default | Meaning                                                                   |
| ------------------------------ | ------- | ------------------------------------------------------------------------- |
| `RETRIEVAL_TOP_K`              | `5`     | Chunks fetched per question, before neighbours are joined (1 to 20)       |
| `RETRIEVAL_MIN_SCORE`          | (none)  | Drop matches below this. Unset: the model's measured value, if it has one |
| `RETRIEVAL_MAX_CONTEXT_TOKENS` | `3000`  | Most estimated tokens of passage text per question                        |
| `SEARCH_RATE_LIMIT_MAX`        | `30`    | Searches per user per window                                              |
| `SEARCH_RATE_LIMIT_WINDOW_MS`  | `60000` | The window                                                                |

### Tests

- `packages/ai-core`: joining (overlapping, touching, contained, gaps, never across pages or documents), ordering, the budget (whole passages only, skipping one that doesn't fit), and `retrieve()` with stubs: the minimum score, the best score still reported, missing chunks, a match whose document disagrees with the database, no documents means no embedding call.
- `pnpm test:db`: `POST /api/search` against PostgreSQL with the fake provider: the exact joined page text, another user's identical document never returned, the document filter, 404 for another user's document, no relevant matches, no minimum, topK, documents not searched and why, validation, sign-in, no caching, the question never logged, the per-user rate limit, and every failure above.
- Browser: upload, search from the navigation, the right page first, an unrelated question finds nothing, a result opens its page, **Search this document**, and no question in any URL.
- By hand against Ollama on 2026-12-28: the searches above, and a one-page PDF whose two overlapping chunks (characters 0 to 913 and 808 to 1,179) came back as one passage equal to the whole page.

### Known gaps

- "Ollama not running" during a search was tested with a stand-in, not by stopping the real Ollama.
- One minimum score for all questions and documents. Re-ranking (a second model that scores each passage against the question) would separate near misses better, at the cost of another local model.
- No keyword search: exact codes or rare names can rank lower than they should. Hybrid search (keywords plus vectors) would help.
- The token budget uses the local estimate, not the generation model's tokenizer, which Phase 9 brings.

## Adding shadcn/ui components

```bash
cd apps/web
pnpm dlx shadcn@latest add dialog
```

## Version notes

- **TypeScript stays on 6.0** until `typescript-eslint` supports 7.
- **ESLint stays on 9** until `eslint-plugin-react`, used by `eslint-config-next`, supports 10. pnpm prints a deprecation warning for it on install.
- **Prisma stays on 7** (pinned to 7.10.1) for now. Prisma ORM 8 was released on 22 December 2026, with a new query API and a CLI without `generate`. Prisma 7 is supported for 18 months after that. Prisma 8 reads this `schema.prisma` unchanged, so upgrading later means rewriting queries, not the schema. That is why the CLI config is named `prisma7.config.ts`: Prisma 8 uses `prisma.config.ts`.

## Roadmap

1. **Monorepo setup (done)**
2. **PostgreSQL and Prisma (done)**
3. **Authentication (done)**
4. **PDF upload and storage (done)**
5. **PDF extraction and chunking (done)**
6. **Embedding providers (done)**
7. **Vector-store interface and local store (done)**
8. **RAG retrieval (done)**
9. LLM integration and streaming
10. Chat interface and citations
11. Testing, security and optimization
12. Docker and deployment
