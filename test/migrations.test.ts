import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";

import { migrate } from "../db/migrate.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "migrations create users on a clean database and are idempotent",
  { skip: !databaseUrl ? "DATABASE_URL is not set" : false },
  async () => {
    const database = new Pool({ connectionString: databaseUrl });

    try {
      await database.query("DROP TABLE IF EXISTS users CASCADE");
      await database.query("DROP TABLE IF EXISTS schema_migrations");

      await migrate(database);
      const firstMigrations = await database.query(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      const firstUsers = await database.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position",
      );

      await migrate(database);
      const secondMigrations = await database.query(
        "SELECT id FROM schema_migrations ORDER BY id",
      );

      assert.deepEqual(firstMigrations.rows, [{ id: "001_users" }]);
      assert.deepEqual(secondMigrations.rows, firstMigrations.rows);
      assert.deepEqual(
        firstUsers.rows.map(({ column_name }) => column_name),
        ["id", "login", "password_hash", "role", "created_at"],
      );
    } finally {
      await database.end();
    }
  },
);
