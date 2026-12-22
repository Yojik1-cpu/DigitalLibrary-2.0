import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const phaseOneMigrations = [
  "001_users",
  "002_books",
  "003_requests",
  "004_reading",
  "004_request_fulfillment",
  "005_book_upload_drafts",
  "006_groups",
  "007_search",
  "008_bookmarks",
];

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
        ...phaseOneMigrations.map((id) => ({ id })),
        { id: "009_epub_contents" },
        { id: "010_catalog_terms" },
        { id: "011_search_jobs" },
        { id: "012_catalog_content" },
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

test(
  "EPUB contents upgrade preserves existing book and draft entries",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const { pool } = database;
    try {
      await pool.query(`CREATE TABLE schema_migrations (
        id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      for (const id of phaseOneMigrations) {
        await pool.query(await readFile(new URL(`../db/${id}.sql`, import.meta.url), "utf8"));
        await pool.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
      }
      await pool.query(`
        INSERT INTO users (login, password_hash, role) VALUES ('legacy', 'unused', 'librarian');
        INSERT INTO books (title) VALUES ('Legacy');
        INSERT INTO sections (book_id, ordinal, plain_text, safe_html) VALUES (1, 1, 'Text', '<p>Text</p>');
        INSERT INTO toc (book_id, section_id, ordinal, title, anchor) VALUES (1, 1, 1, 'Saved', 'start');
        INSERT INTO book_upload_drafts (id, session_hash, title, expires_at)
          VALUES (gen_random_uuid(), decode(repeat('00', 32), 'hex'), 'Draft', NOW() + INTERVAL '1 hour');
        INSERT INTO book_upload_draft_sections (draft_id, ordinal, plain_text, safe_html)
          SELECT id, 1, 'Text', '<p>Text</p>' FROM book_upload_drafts;
        INSERT INTO book_upload_draft_toc (draft_id, section_ordinal, ordinal, title, anchor)
          SELECT id, 1, 1, 'Pending', 'next' FROM book_upload_drafts;
      `);
      await migrate(pool);
      await migrate(pool);
      assert.deepEqual((await pool.query("SELECT token FROM catalog_terms")).rows, [{ token: "legacy" }]);
      const contents = await pool.query(`
        SELECT title, anchor, text_offset, depth FROM toc
        UNION ALL SELECT title, anchor, text_offset, depth FROM book_upload_draft_toc
        ORDER BY title
      `);
      assert.deepEqual(contents.rows, [
        { title: "Pending", anchor: "next", text_offset: 0, depth: 0 },
        { title: "Saved", anchor: "start", text_offset: 0, depth: 0 },
      ]);
    } finally {
      await database.close();
    }
  },
);

test("011 upgrades legacy vectors without losing addresses or rescheduling completed work", {
  skip: !databaseUrl && "TEST_DATABASE_URL is not set",
}, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await pool.query("CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz DEFAULT now())");
  for (const id of [...phaseOneMigrations, "009_epub_contents"]) {
    await pool.query(await readFile(new URL(`../db/${id}.sql`, import.meta.url), "utf8"));
    await pool.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
  }
  await pool.query(`
    INSERT INTO books (title) VALUES ('Архив');
    INSERT INTO sections (book_id,ordinal,plain_text,safe_html) VALUES (1,1,'Текст','');
    INSERT INTO book_search_index (book_id,status) VALUES (1,'ready');
    INSERT INTO search_fragments (book_id,section_id,start_offset,end_offset,excerpt,embedding)
      VALUES (1,1,0,5,'Текст','[1,2,3,4,5,6,7,8]');
  `);
  await migrate(pool);
  const fragments = () => pool.query("SELECT start_offset,end_offset,excerpt,embedding FROM search_fragments");
  assert.deepEqual((await fragments()).rows, [{ start_offset: 0, end_offset: 5, excerpt: "Текст", embedding: null }]);
  assert.deepEqual((await pool.query("SELECT kind,status FROM book_search_index ORDER BY kind")).rows,
    [{ kind: "metadata", status: "pending" }, { kind: "text", status: "pending" }]);
  await assert.rejects(pool.query("UPDATE search_fragments SET embedding='[1,2]'"), /check constraint/i);
  await assert.rejects(pool.query("UPDATE search_fragments SET embedding='[1,2]', dimensions=3, profile='v1', fingerprint='x'"), /check constraint/i);
  await pool.query("UPDATE search_fragments SET embedding='[1,2]', dimensions=2, profile='v1', fingerprint='x'");
  await migrate(pool);
  assert.deepEqual((await fragments()).rows, [{ start_offset: 0, end_offset: 5, excerpt: "Текст", embedding: "[1,2]" }]);
  assert.equal((await pool.query("SELECT 1 FROM book_search_index")).rowCount, 2);
});
