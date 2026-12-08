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
        { id: "006_groups" },
        { id: "007_search" },
        { id: "008_bookmarks" },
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
      const groupTables = await database.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN ('groups', 'group_books')
         ORDER BY table_name`,
      );
      assert.deepEqual(
        groupTables.rows.map(({ table_name }) => table_name),
        ["group_books", "groups"],
      );
      const groupBookPrimaryKey = await database.pool.query<{
        constraint_type: string;
      }>(
        `SELECT constraint_type
         FROM information_schema.table_constraints
         WHERE table_schema = 'public'
           AND table_name = 'group_books'
           AND constraint_type = 'PRIMARY KEY'`,
      );
      assert.equal(groupBookPrimaryKey.rowCount, 1);
      const groupForeignKeys = await database.pool.query<{
        constraint_name: string;
        delete_action: string;
      }>(
        `SELECT constraint_row.conname AS constraint_name,
                constraint_row.confdeltype AS delete_action
         FROM pg_constraint AS constraint_row
         WHERE constraint_row.contype = 'f'
           AND constraint_row.conrelid IN ('groups'::regclass, 'group_books'::regclass)
         ORDER BY constraint_row.conname`,
      );
      assert.deepEqual(
        groupForeignKeys.rows.map((constraint) => [
          constraint.constraint_name,
          constraint.delete_action,
        ]),
        [
          ["group_books_book_id_fkey", "c"],
          ["group_books_group_id_fkey", "c"],
          ["groups_owner_id_fkey", "c"],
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
