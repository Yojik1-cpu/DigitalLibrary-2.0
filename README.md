# DigitalLibrary-2.0

## Teammate setup

Prerequisites are Node.js 22 or newer and Docker Desktop.

See [application checks for issue #32](QA.md) for a clean database setup,
local test accounts, the browser walkthrough and the results of the test run.

```powershell
git clone https://github.com/Yojik1-cpu/DigitalLibrary-2.0.git
Set-Location DigitalLibrary-2.0
npm.cmd ci
npm.cmd --prefix web/reader ci
npm.cmd --prefix web/reader run build
```

Start PostgreSQL and configure the backend connection:

```powershell
docker compose up -d postgres
$env:DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5432/digital_library"
$env:SESSION_SECRET = "local-development-secret"
npm.cmd run migrate
docker compose exec postgres psql -U digital_library -d digital_library -c "\dt"
```

The migration command uses `DATABASE_URL`; the verification command inspects
that same PostgreSQL service, so `schema_migrations` and `users` are visible
in the database that was actually migrated.

Run the checks and build:

```powershell
npm.cmd run typecheck
npm.cmd run frontend:typecheck
npm.cmd run build
```

For the PostgreSQL-backed migration test, start the isolated database and set
its connection URL before running the suite:

```powershell
docker compose up -d postgres-test
$env:TEST_DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5433/digital_library_test"
npm.cmd test
```

Start the backend on port 3100 and verify it:

```powershell
$env:PORT = "3100"
npm.cmd run dev
```

With the server running, use `http://127.0.0.1:3100/health` for the health
check and `http://127.0.0.1:3100/login` for the integrated desktop interface.
After signing in, readers use `/` and `/my-requests`; librarians use `/` and
`/requests`. Stop PostgreSQL when finished with `docker compose down`.

To view the frontend demonstration shell separately, run `npx.cmd serve frontend`
and open the URL it prints, or open `frontend/index.html` directly.

The app currently supports sign-in/session/logout, catalog browsing and
sorting, book details and table of contents, reader-owned personal groups
(including creating the first group with a book from its card), librarian-only book deletion,
reader request submission/history, and librarian request moderation. Requests
move from pending into work or rejection; librarians can fulfill an in-progress
request by entering the ID of an existing catalog book. Librarians can edit
book title, author, year, description, and tags at `/books/:bookId/edit`, and
upload EPUB files at `/manage-books/upload`; after validation and parsing,
librarians review and can edit the extracted metadata at
`/manage-books/review/:draftId`. A book and its sanitized section content, table
of contents, and supported local images enter the catalog only after the
librarian explicitly saves. Review drafts are server-stored, bound to the
current session, and expire after one hour; the source EPUB archive is not
retained. The reader opens saved EPUB sections with their local images and can
jump to a bookmark's stable position. The catalog searches book metadata.
Readers can sign up at `/register` with a login and password and enter the catalog immediately.
Librarian accounts are provisioned separately. The migration integration test requires a
`TEST_DATABASE_URL` that differs from `DATABASE_URL`; without it the test is
reported as skipped rather than touching the development database.

## Backend

Install dependencies with `npm.cmd ci`. Copy `.env.example` to `.env`, set
`DATABASE_URL` and `SESSION_SECRET`, then start PostgreSQL with
`docker compose up -d postgres`. Apply migrations with `npm.cmd run migrate`.
Start the backend with `npm.cmd run dev`, or run `npm.cmd run build` followed
by `npm.cmd start`; the health check is available at
`http://127.0.0.1:3000/health`.

For integration tests, start the isolated test server with
`docker compose up -d postgres-test` and set `TEST_DATABASE_URL` to its
connection URL. Each test creates and drops its own temporary PostgreSQL
database, so test data is not shared between test cases or with development.

Run checks with `npm.cmd run typecheck` and `npm.cmd test`.

## Frontend

The desktop product pages are server-rendered at `/login`, `/`, `/books/:bookId`,
`/books/:bookId/edit`, `/reader/:bookId`, `/my-bookmarks`, `/my-groups`,
`/my-groups/:groupId`, `/my-requests`,
`/requests`, `/manage-books`, `/manage-books/upload`, and
`/manage-books/review/:draftId`. Librarians can edit book metadata and review
EPUB metadata before explicitly saving an upload from the integrated
interface. Styles and login/sign-out interactions are served by the same app;
no separate frontend server is needed. The reader uses the Vite build in
`dist/reader`. Rebuild it with `npm.cmd --prefix web/reader run build` after
editing reader sources. The standalone
`frontend/index.html` remains a local-only demonstration shell and is not the
authenticated product UI.

Run `npm.cmd run frontend:typecheck` to type-check the standalone shell's frontend
contract.
