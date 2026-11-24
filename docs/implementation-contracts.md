# Implementation contracts

This document records the deliberately small first-stage contract for the
Digital Library server scaffold.

## Confirmed contracts

- Runtime: Node.js 22 or newer.
- Language/runtime format: TypeScript compiled and run as native ESM.
- HTTP framework: Fastify 5.
- Application construction: `src/app.ts` exports `buildApp()`, which creates
  and configures the Fastify instance but does not call `listen`.
- Server lifecycle: `src/server.ts` owns listening and closes the Fastify
  instance on `SIGINT` and `SIGTERM`.
- Health check: `GET /health` returns HTTP 200 and
  `{ "status": "ok" }`.
- Tests use Vitest and Fastify `inject`; the application test does not bind a
  network port.
- Local defaults are `HOST=127.0.0.1` and `PORT=3000`, overridable with
  environment variables.
- PostgreSQL migrations create the users table, and authentication exposes
  signed sessions with the user's role.
- The desktop frontend is served by the Fastify app at `/login`, `/`,
  `/my-requests`, and `/requests`; shared CSS and JavaScript are served from
  `/assets/` and copied into the production build.
- The standalone `frontend/index.html` remains a local-only demonstration
  shell; product UI routes use server-rendered templates and existing backend
  behavior.

## Explicitly out of scope for this stage

Catalog search, EPUB import and processing, a full EPUB reader, and metadata
editing are not included.

## Open decisions

- API versioning, error response shape, and request validation policy.
- Catalog metadata model and EPUB storage/processing strategy.
- Frontend framework and hosting beyond the current Fastify-rendered pages.
- Production observability, deployment topology, and secret management.
