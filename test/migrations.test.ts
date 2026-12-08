import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
        { id: "004_reading" },
        { id: "004_request_fulfillment" },
        { id: "005_book_upload_drafts" },
      ]);
      assert.deepEqual(secondMigrations.rows, firstMigrations.rows);
      assert.deepEqual(
        firstUsers.rows.map(({ column_name }) => column_name),
        ["id", "login", "password_hash", "role", "created_at"],
      );
      const requestColumns = await database.pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'requests' ORDER BY ordinal_position",
      );
      assert.deepEqual(
        requestColumns.rows.map(({ column_name }) => column_name),
        ["id", "author_id", "message", "status", "created_at", "book_id"],
      );
      const uploadDraftTables = await database.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name LIKE 'book_upload_draft%'
         ORDER BY table_name`,
      );
      assert.deepEqual(
        uploadDraftTables.rows.map(({ table_name }) => table_name),
        [
          "book_upload_draft_images",
          "book_upload_draft_sections",
          "book_upload_draft_toc",
          "book_upload_drafts",
        ],
      );
    } finally {
      await database.close();
    }
  },
);

test(
  "request fulfillment migration upgrades accepted requests to in progress",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const legacyMigrations = ["001_users", "002_books", "003_requests"];

    try {
      await database.pool.query(`
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      for (const id of legacyMigrations) {
        const sql = await readFile(
          new URL(`../db/${id}.sql`, import.meta.url),
          "utf8",
        );
        await database.pool.query(sql);
        await database.pool.query(
          "INSERT INTO schema_migrations (id) VALUES ($1)",
          [id],
        );
      }

      const user = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('legacy-reader', 'unused', 'reader')
         RETURNING id`,
      );
      const request = await database.pool.query<{ id: string }>(
        `INSERT INTO requests (author_id, message, status)
         VALUES ($1, 'Please keep my accepted request.', 'accepted')
         RETURNING id`,
        [user.rows[0].id],
      );

      await migrate(database.pool);

      const migrated = await database.pool.query<{ status: string }>(
        "SELECT status FROM requests WHERE id = $1",
        [request.rows[0].id],
      );
      assert.equal(migrated.rows[0].status, "in_progress");
    } finally {
      await database.close();
    }
  },
);
