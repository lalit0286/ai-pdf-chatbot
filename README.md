# AI PDF Chatbot

Upload PDFs, ask questions, and get streamed answers that cite the passages they came from.

**Status: Phase 1 of 12.** The monorepo, tooling, API shell and web shell work. There are no accounts, uploads or AI features yet.

## Requirements

- Node.js 22.18+, 24.11+ or 26+
- pnpm 10 (`npm install -g pnpm@10`)

No database, Docker or API key is needed until Phase 2.

## Setup

```bash
pnpm install
pnpm setup:env   # creates .env and apps/web/.env.local, never overwrites
pnpm dev         # web on http://localhost:3000, API on http://localhost:4000
```

Open http://localhost:3000. It should say **API connected**. Stop the API and the page switches to an error within about 10 seconds.

## Commands

| Command                       | What it does                           |
| ----------------------------- | -------------------------------------- |
| `pnpm dev`                    | Runs both apps with reload             |
| `pnpm dev:api`/`pnpm dev:web` | Runs one app                           |
| `pnpm check`                  | Formatting, lint, types and tests      |
| `pnpm test`                   | Tests only                             |
| `pnpm build` / `pnpm start`   | Builds and runs the production bundles |
| `pnpm format`                 | Formats the code                       |

## Architecture

Dependencies point one way: apps depend on packages, never the reverse.

| Package             | Responsibility                                                   |
| ------------------- | ---------------------------------------------------------------- |
| `apps/web`          | Next.js UI. Talks to the API over HTTP only                      |
| `apps/api`          | Express API: HTTP, auth, jobs, and concrete provider adapters    |
| `packages/shared`   | Zod schemas and types that form the contract between web and API |
| `packages/ai-core`  | RAG steps and provider interfaces, with no I/O (from Phase 5)    |
| `packages/database` | Prisma schema, migrations and client (from Phase 2)              |

Workspace packages export TypeScript source, so there is no package build step. `tsup` bundles them into the API and Next.js compiles them into the web app.

### Request path in the API

```
request ID + logging → security headers → CORS → /api/health
  → rate limit → JSON body → feature routes → 404 → error handler
```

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

## Adding shadcn/ui components

```bash
cd apps/web
pnpm dlx shadcn@latest add dialog
```

## Version notes

- **TypeScript stays on 6.0** until `typescript-eslint` supports 7.
- **ESLint stays on 9** until `eslint-plugin-react`, used by `eslint-config-next`, supports 10. pnpm prints a deprecation warning for it on install.

## Roadmap

1. **Monorepo setup (done)**
2. PostgreSQL and Prisma
3. Authentication
4. PDF upload and storage
5. PDF extraction and chunking
6. Embedding providers
7. Vector-store interface and mock
8. RAG retrieval
9. LLM integration and streaming
10. Chat interface and citations
11. Testing, security and optimization
12. Docker and deployment
