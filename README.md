# DigitalLibrary-2.0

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
