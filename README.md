# AI PDF Chatbot

Upload PDFs, ask questions, and get streamed answers that cite the passages they came from.

**Status: Phase 5 of 12.** Accounts work, and signed-in users can upload PDFs, see them listed, preview, download and delete them, within a per-user storage quota. A background worker extracts each PDF's text and splits it into chunks, which the document page shows. Documents end at **Text extracted**: nothing is searchable yet, because embeddings and vector search arrive in Phases 6 and 7. There are no AI calls yet.

## Requirements

- Node.js 22.18+, 24.11+ or 26+
- pnpm 10 (`npm install -g pnpm@10`)
- PostgreSQL 18: Docker with Compose v2 is the easiest way, or [your own server](#using-your-own-postgresql)

No API key is needed yet.

## Setup

```bash
pnpm install     # also generates the Prisma client
pnpm setup:env   # creates .env and apps/web/.env.local, never overwrites
pnpm db:up       # starts PostgreSQL in Docker and waits until it is healthy
pnpm db:deploy   # applies the migrations
pnpm dev         # web on http://localhost:3000, API on http://localhost:4000, and the worker
```

Open http://localhost:3000. It should say **API connected** and offer **Create an account**. After registering you land on `/dashboard`; **Documents** in the sidebar is where PDFs are uploaded. With the default settings they are stored in `apps/api/storage/`, which git ignores. Stop the API and the page switches to an error within about 10 seconds. http://localhost:4000/api/health/ready answers 200 when the database is reachable and 503 when it is not.

**Upgrading from an earlier phase?** Your `.env` predates the new settings, and the API refuses to start without `DATABASE_URL` and `JWT_SECRET`. Run `pnpm setup:env`: it lists the variables your file is missing. Copy them from `.env.example`, then run `pnpm db:deploy` for any new migration. Phase 4 added the upload and storage settings. Phase 5 adds a migration (`pnpm db:deploy`) and the [processing settings](#processing-settings), which all have defaults.

## Commands

| Command                       | What it does                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm dev`                    | Runs the web app, the API and the worker, with reload                                    |
| `pnpm dev:api`/`pnpm dev:web` | Runs one app (`dev:api` runs the API and its worker)                                     |
| `pnpm dev:worker`             | Runs only the background worker                                                          |
| `pnpm check`                  | Formatting, lint, types and unit tests                                                   |
| `pnpm test`                   | Unit tests only (no database needed)                                                     |
| `pnpm test:db`                | Integration tests against PostgreSQL                                                     |
| `pnpm test:e2e`               | Browser tests (see below)                                                                |
| `pnpm build` / `pnpm start`   | Builds and runs the production bundles                                                   |
| `pnpm format`                 | Formats the code                                                                         |
| `pnpm db:up` / `pnpm db:down` | Starts / stops the Docker database                                                       |
| `pnpm db:migrate`             | Creates and applies a migration (dev)                                                    |
| `pnpm db:deploy`              | Applies pending migrations, no prompts                                                   |
| `pnpm db:generate`            | Regenerates the Prisma client                                                            |
| `pnpm db:studio`              | Opens Prisma Studio to browse the data                                                   |
| `pnpm storage:cleanup`        | Reports stored files without documents and documents without files ([details](#cleanup)) |
| `pnpm chunk:pdf <file.pdf>`   | Prints a PDF's chunks and statistics, no database needed ([details](#the-learning-tool)) |

## Architecture

Dependencies point one way: apps depend on packages, never the reverse.

| Package             | Responsibility                                                    |
| ------------------- | ----------------------------------------------------------------- |
| `apps/web`          | Next.js UI. Talks to the API over HTTP only                       |
| `apps/api`          | Express API and the background worker: HTTP, auth, jobs, adapters |
| `packages/shared`   | Zod schemas and types that form the contract between web and API  |
| `packages/ai-core`  | RAG steps with no I/O: text cleaning and chunking (Phase 5)       |
| `packages/database` | Prisma schema, migrations, client and ownership-scoped queries    |

Workspace packages export TypeScript source, so there is no package build step. `tsup` bundles them into the API and Next.js compiles them into the web app.

### Request path in the API

```
request ID + logging → security headers → CORS → /api/health, /api/health/ready
  → rate limit → JSON body → /api/auth, /api/documents → 404 → error handler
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
| `.env`                | `apps/api` only | Server settings and, later, secrets                 |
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

**Embeddings are not stored in PostgreSQL.** They will live behind the vector-store interface (Phase 7), keyed by document and chunk IDs.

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

| Status       | Label in the UI     | Means                                                                                      |
| ------------ | ------------------- | ------------------------------------------------------------------------------------------ |
| `PENDING`    | **Queued**          | Uploaded, and its job is waiting for a worker                                              |
| `PROCESSING` | **Extracting text** | A worker is on it (or was, and died: see below)                                            |
| `EXTRACTED`  | **Text extracted**  | Text and chunks are saved. **Not searchable yet**: embeddings come in Phase 6, search in 7 |
| `FAILED`     | **Failed**          | With a readable reason. **Retry** queues it again                                          |
| `READY`      | **Ready**           | Not used yet: Phase 7 sets it once the chunks are embedded and searchable                  |

```
upload ──► PENDING ──► PROCESSING ──► EXTRACTED            (Phase 6 continues from here)
                           │
                           └──► FAILED ──retry──► PENDING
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

Each chunk stores its index, page, text, its offsets in the page's cleaned text, its length and its overlap. The document stores the settings used (`{ size, overlap, lengthUnit, version }`). After a settings change, or a new chunker version, old documents can be recognised and reprocessed with **Retry**. Sizes are in **characters** (Unicode code points). Embedding models count **tokens**, about 4 characters of English each and fewer for Hindi, so the length function is a parameter, and Phase 6 can pass the embedding model's real tokenizer.

### The learning tool

```bash
pnpm chunk:pdf ~/Downloads/some.pdf --size 500 --overlap 50
pnpm chunk:pdf some.pdf --length tokens --size 250   # estimated tokens instead of characters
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
- **Character counts are an estimate of tokens.** Phase 6 should measure chunks with the embedding model's tokenizer.
- **Recovery takes time:** a killed worker's job is retried after 30 to 90 seconds, and a job lost any other way within about 2 minutes (the sweep).
- Changing the chunk settings does not reprocess existing documents by itself.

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
6. Embedding providers
7. Vector-store interface and mock
8. RAG retrieval
9. LLM integration and streaming
10. Chat interface and citations
11. Testing, security and optimization
12. Docker and deployment
