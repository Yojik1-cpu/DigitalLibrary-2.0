import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-delete-test-secret";

async function bookRowCounts(database: Pool, bookId: string) {
  const result = await database.query<{
    books: string;
    sections: string;
    toc: string;
    images: string;
  }>(
    `SELECT
       (SELECT count(*) FROM books WHERE id = $1) AS books,
       (SELECT count(*) FROM sections WHERE book_id = $1) AS sections,
       (SELECT count(*) FROM toc WHERE book_id = $1) AS toc,
       (SELECT count(*) FROM images WHERE book_id = $1) AS images`,
    [bookId],
  );
  return result.rows[0];
}

test(
  "librarian deletion is transactional, cascades related rows, and returns 404 when repeated",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);

      const users = await database.pool.query<{ id: string; role: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('reader', 'unused', 'reader'), ('librarian', 'unused', 'librarian')
         RETURNING id, role`,
      );
      const reader = users.rows.find((user) => user.role === "reader");
      const librarian = users.rows.find((user) => user.role === "librarian");
      assert.ok(reader);
      assert.ok(librarian);

      const book = await database.pool.query<{ id: string }>(
        "INSERT INTO books (title) VALUES ('Delete me') RETURNING id",
      );
      const bookId = book.rows[0].id;
      const sections = await database.pool.query<{ id: string }>(
        `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
         VALUES
           ($1, 1, 'First section', '<p>First section</p>'),
           ($1, 2, 'Second section', '<p>Second section</p>')
         RETURNING id`,
        [bookId],
      );
      await database.pool.query(
        `INSERT INTO toc (book_id, section_id, ordinal, title)
         VALUES ($1, $2, 1, 'First'), ($1, $3, 2, 'Second')`,
        [bookId, sections.rows[0].id, sections.rows[1].id],
      );
      await database.pool.query(
        `INSERT INTO images (book_id, section_id, source_path, media_type, content)
         VALUES
           ($1, $2, 'first.png', 'image/png', $3),
           ($1, NULL, 'cover.png', 'image/png', $3)`,
        [bookId, sections.rows[0].id, Buffer.from("image")],
      );

      const before = await bookRowCounts(database.pool, bookId);
      assert.deepEqual(before, {
        books: "1",
        sections: "2",
        toc: "2",
        images: "2",
      });

      const readerToken = createSessionToken(reader.id, sessionSecret);
      const refused = await app.inject({
        method: "POST",
        url: `/books/${bookId}/delete`,
        headers: { cookie: `dl_session=${readerToken}` },
      });
      assert.equal(refused.statusCode, 403);
      assert.deepEqual(refused.json(), { error: "Forbidden" });
      assert.deepEqual(await bookRowCounts(database.pool, bookId), before);

      const librarianToken = createSessionToken(librarian.id, sessionSecret);
      const csrfToken = csrfTokenForSession(librarianToken, sessionSecret);
      const missingCsrf = await app.inject({
        method: "POST",
        url: `/books/${bookId}/delete`,
        headers: { cookie: `dl_session=${librarianToken}` },
      });
      assert.equal(missingCsrf.statusCode, 400);
      assert.deepEqual(await bookRowCounts(database.pool, bookId), before);

      const deleted = await app.inject({
        method: "POST",
        url: `/books/${bookId}/delete`,
        headers: {
          cookie: `dl_session=${librarianToken}`,
          "x-csrf-token": csrfToken,
        },
      });
      assert.equal(deleted.statusCode, 303);
      assert.equal(deleted.headers.location, "/");
      assert.deepEqual(await bookRowCounts(database.pool, bookId), {
        books: "0",
        sections: "0",
        toc: "0",
        images: "0",
      });

      const repeated = await app.inject({
        method: "POST",
        url: `/books/${bookId}/delete`,
        headers: {
          cookie: `dl_session=${librarianToken}`,
          "x-csrf-token": csrfToken,
        },
      });
      assert.equal(repeated.statusCode, 404);
      assert.deepEqual(repeated.json(), { error: "Not found" });
    } finally {
      await app.close();
      await database.close();
    }
  },
);
