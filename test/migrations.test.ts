import assert from "node:assert/strict";
import test from "node:test";

import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

test(
  "migrations create users on a clean database and are idempotent",
  {
    skip: !databaseUrl
      ? "TEST_DATABASE_URL is not set"
      : false,
  },
  async () => {
    const database = await createTestDatabase();

    try {
      await migrate(database.pool);
      const firstMigrations = await database.pool.query(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      const firstUsers = await database.pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position",
      );

      await migrate(database.pool);
      const secondMigrations = await database.pool.query(
        "SELECT id FROM schema_migrations ORDER BY id",
      );

      assert.deepEqual(firstMigrations.rows, [
        { id: "001_users" },
        { id: "002_books" },
        { id: "003_requests" },
      ]);
      assert.deepEqual(secondMigrations.rows, firstMigrations.rows);
      assert.deepEqual(
        firstUsers.rows.map(({ column_name }) => column_name),
        ["id", "login", "password_hash", "role", "created_at"],
      );
    } finally {
      await database.close();
    }
  },
);
