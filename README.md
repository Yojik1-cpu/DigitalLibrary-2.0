# DigitalLibrary-2.0

## Teammate setup

Prerequisites: Node.js 22 or newer and Docker Desktop. Clone the repository,
then switch to the integration branch:

```powershell
git clone https://github.com/Yojik1-cpu/DigitalLibrary-2.0.git
Set-Location DigitalLibrary-2.0
git switch feature/integration-foundation
npm install
```

Start PostgreSQL and configure the backend connection:

```powershell
docker compose up -d postgres
$env:DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5432/digital_library"
$env:SESSION_SECRET = "local-development-secret"
npm run migrate
docker compose exec postgres psql -U digital_library -d digital_library -c "\dt"
```

The migration command uses `DATABASE_URL`; the verification command inspects
that same PostgreSQL service, so `schema_migrations` and `users` are visible
in the database that was actually migrated.

Run the checks and build:

```powershell
npm test
npm run typecheck
npm run frontend:typecheck
npm run build
```

For the PostgreSQL-backed migration test, start the isolated database and set
its connection URL before running the suite:

```powershell
docker compose up -d postgres-test
$env:TEST_DATABASE_URL = "postgres://digital_library:digital_library@127.0.0.1:5433/digital_library_test"
npm test
```

Start the backend on port 3100 and verify it:

```powershell
$env:PORT = "3100"
npm run dev
```

With the server running, use `http://127.0.0.1:3100/health` for the health
check and `http://127.0.0.1:3100/login` for the login form. Stop PostgreSQL
when finished with `docker compose down`.

To view the frontend demonstration shell separately, run `npx serve frontend`
and open the URL it prints, or open `frontend/index.html` directly.

The backend foundation currently covers the server scaffold, migrations,
health check, and auth/session flow. Catalog APIs, import, and the complete
reader are not implemented yet. The migration integration test requires a
`TEST_DATABASE_URL` that differs from `DATABASE_URL`; without it the test is
reported as skipped rather than touching the development database.

## Backend

Install dependencies with `npm ci`. Copy `.env.example` to `.env`, set
`DATABASE_URL` and `SESSION_SECRET`, then start PostgreSQL with
`docker compose up -d postgres`. Apply migrations with `npm run migrate`.
Start the backend with `npm run dev` or build and run it with
`npm run build && npm start`; the health check is available at
`http://127.0.0.1:3000/health`.

For integration tests, start the isolated test server with
`docker compose up -d postgres-test` and set `TEST_DATABASE_URL` to its
connection URL. Each test creates and drops its own temporary PostgreSQL
database, so test data is not shared between test cases or with development.

Run checks with `npm run typecheck` and `npm test`.

## Frontend shell

The first UI stage is a dependency-free static shell in `frontend/`. Open
`frontend/index.html` in a browser to explore the catalog, reader preview, and
local-only sign-in form. The TypeScript boundary for the future backend
integration is in `frontend/contracts.ts`; it intentionally defines
capabilities without assuming HTTP routes or payload details.

Run `npm run frontend:typecheck` to type-check the frontend contract. To view
the shell from a local server, run `npx serve frontend` and open the printed
URL; opening `frontend/index.html` directly also works.
