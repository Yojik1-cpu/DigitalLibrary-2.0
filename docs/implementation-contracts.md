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
  `/my-requests`, `/requests`, `/books/:bookId/edit`, and
  `/manage-books/upload` and `/manage-books/review/:draftId`; shared CSS and
  JavaScript are served from `/assets/` and copied into the production build.
- Book metadata is stored in `books` (`title`, `author`, `year`, `description`,
  and `tags`). Librarians edit those fields at `/books/:bookId/edit`; requests
  use the existing signed-in session and session-bound CSRF token.
- EPUB imports are parsed before any catalog rows are created. Extracted
  metadata and content are stored in session-bound upload-draft tables for one
  hour; the explicit review save writes the book and its content atomically,
  while cancellation or expiry removes the draft.
- Readers own personal groups with a name and optional description. The first
  group created from a book card and its initial book membership are committed
  together; later card submissions do not add books to an existing group.
  Deleting a group removes its membership rows but not catalog books.
- The standalone `frontend/index.html` remains a local-only demonstration
  shell; product UI routes use server-rendered templates and existing backend
  behavior.

## Product scope

Metadata editing and librarian EPUB import are implemented on the integrated
desktop pages. Catalog search and a full EPUB reader remain outside the current
product flow.

## Open decisions

- API versioning, error response shape, and request validation policy.
- Frontend framework and hosting beyond the current Fastify-rendered pages.
- Production observability, deployment topology, and secret management.
