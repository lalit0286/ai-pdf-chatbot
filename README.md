# AI PDF Chatbot

Upload PDFs, ask questions, and get streamed answers that cite the passages they came from.

**Status: Phase 3 of 12.** Accounts work: registration, login, sessions that survive reloads, and logout across tabs, on top of the PostgreSQL schema and ownership-scoped data access. There are no uploads or AI features yet.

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
pnpm dev         # web on http://localhost:3000, API on http://localhost:4000
```

Open http://localhost:3000. It should say **API connected** and offer **Create an account**. After registering you land on `/dashboard`. Stop the API and the page switches to an error within about 10 seconds. http://localhost:4000/api/health/ready answers 200 when the database is reachable and 503 when it is not.

**Upgrading from an earlier phase?** Your `.env` predates the new settings, and the API refuses to start without `DATABASE_URL` and `JWT_SECRET`. Run `pnpm setup:env`: it lists the variables your file is missing. Copy them from `.env.example`, then run `pnpm db:deploy` for the new migration.

## Commands

| Command                       | What it does                           |
| ----------------------------- | -------------------------------------- |
| `pnpm dev`                    | Runs both apps with reload             |
| `pnpm dev:api`/`pnpm dev:web` | Runs one app                           |
| `pnpm check`                  | Formatting, lint, types and unit tests |
| `pnpm test`                   | Unit tests only (no database needed)   |
| `pnpm test:db`                | Integration tests against PostgreSQL   |
| `pnpm test:e2e`               | Browser tests (see below)              |
| `pnpm build` / `pnpm start`   | Builds and runs the production bundles |
| `pnpm format`                 | Formats the code                       |
| `pnpm db:up` / `pnpm db:down` | Starts / stops the Docker database     |
| `pnpm db:migrate`             | Creates and applies a migration (dev)  |
| `pnpm db:deploy`              | Applies pending migrations, no prompts |
| `pnpm db:generate`            | Regenerates the Prisma client          |
| `pnpm db:studio`              | Opens Prisma Studio to browse the data |

## Architecture

Dependencies point one way: apps depend on packages, never the reverse.

| Package             | Responsibility                                                   |
| ------------------- | ---------------------------------------------------------------- |
| `apps/web`          | Next.js UI. Talks to the API over HTTP only                      |
| `apps/api`          | Express API: HTTP, auth, jobs, and concrete provider adapters    |
| `packages/shared`   | Zod schemas and types that form the contract between web and API |
| `packages/ai-core`  | RAG steps and provider interfaces, with no I/O (from Phase 5)    |
| `packages/database` | Prisma schema, migrations, client and ownership-scoped queries   |

Workspace packages export TypeScript source, so there is no package build step. `tsup` bundles them into the API and Next.js compiles them into the web app.

### Request path in the API

```
request ID + logging → security headers → CORS → /api/health, /api/health/ready
  → rate limit → JSON body → /api/auth → feature routes → 404 → error handler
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

`pnpm test:e2e` runs Playwright against a production build of the web app (port 3100, built into `apps/web/.next-e2e`) and the API (port 4100) on `TEST_DATABASE_URL`, with 5-second access tokens. It does not disturb a running `pnpm dev`. Run `pnpm test:db` once first, which creates the test database. It covers registration, staying signed in across a reload, inline errors, protected-route redirects and return paths, open-redirect protection, logout across tabs, silent recovery from an expired access token, and two tabs refreshing at the same moment.

Playwright's own Chromium needs `pnpm --filter @pdf-chat/web exec playwright install chromium`. To use an installed Chrome instead: `E2E_BROWSER_CHANNEL=chrome pnpm test:e2e`.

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
4. PDF upload and storage
5. PDF extraction and chunking
6. Embedding providers
7. Vector-store interface and mock
8. RAG retrieval
9. LLM integration and streaming
10. Chat interface and citations
11. Testing, security and optimization
12. Docker and deployment
