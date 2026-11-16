# DigitalLibrary-2.0

Start the development database with `docker compose up -d postgres`. For
integration tests, start the isolated test server with
`docker compose up -d postgres-test` and set `TEST_DATABASE_URL` to its
connection URL. Each test creates and drops its own temporary PostgreSQL
database, so test data is not shared between test cases or with development.