import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-edit-test-secret";

function cookieFor(userId: string): string {
  return `dl_session=${createSessionToken(userId, sessionSecret)}`;
}

function csrfFrom(html: string): string {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  if (!match) {
    throw new Error("CSRF token was not rendered");
  }
  return match[1];
}

function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

test(
  "librarian edits book details without changing the text or anchors",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const guest = await app.inject({ method: "GET", url: "/books/1/edit" });
      assert.equal(guest.statusCode, 302);
      assert.equal(guest.headers.location, "/login");

      const reader = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('reader', 'unused', 'reader')
         RETURNING id`,
      );
      const librarian = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('librarian', 'unused', 'librarian')
         RETURNING id`,
      );
      const readerCookie = cookieFor(reader.rows[0].id);
      const librarianCookie = cookieFor(librarian.rows[0].id);
      const readerGet = await app.inject({
        method: "GET",
        url: "/books/1/edit",
        headers: { cookie: readerCookie },
      });
      const readerPost = await app.inject({
        method: "POST",
        url: "/books/1/edit",
        headers: { cookie: readerCookie, "content-type": "application/x-www-form-urlencoded" },
        payload: "title=Nope",
      });
      assert.equal(readerGet.statusCode, 403);
      assert.equal(readerPost.statusCode, 403);

      const book = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title, author, year, description, tags, open_count)
         VALUES ('Old title', 'Old author', 1990, 'Old text', ARRAY['old'], 4)
         RETURNING id`,
      );
      const bookId = book.rows[0].id;
      await database.pool.query(
        `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
         VALUES ($1, 1, 'Once there was a bun.', '<p>Once.</p>')
         RETURNING id`,
        [bookId],
      );
      const section = await database.pool.query<{ id: string }>(
        "SELECT id FROM sections WHERE book_id = $1",
        [bookId],
      );
      await database.pool.query(
        `INSERT INTO toc (book_id, section_id, ordinal, title, anchor)
         VALUES ($1, $2, 1, 'Start', 'start')`,
        [bookId, section.rows[0].id],
      );

      const form = await app.inject({
        method: "GET",
        url: `/books/${bookId}/edit`,
        headers: { cookie: librarianCookie },
      });
      assert.equal(form.statusCode, 200);
      assert.match(form.body, /Old title/);
      const csrf = csrfFrom(form.body);

      const blank = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody({
          title: "   ",
          author: "Kept author",
          year: "2001",
          description: "Kept description",
          tags: "folk",
          _csrf: csrf,
        }),
      });
      assert.equal(blank.statusCode, 400);
      assert.match(blank.body, /Укажите название книги/);
      assert.match(blank.body, /Kept author/);
      assert.match(blank.body, /Kept description/);
      const unchanged = await database.pool.query(
        "SELECT title FROM books WHERE id = $1",
        [bookId],
      );
      assert.equal(unchanged.rows[0].title, "Old title");

      const missingToken = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody({ title: "New title" }),
      });
      assert.equal(missingToken.statusCode, 400);

      const saved = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody({
          title: "  New title  ",
          author: "",
          year: "",
          description: "A & bun",
          tags: "folk\ntale",
          _csrf: csrf,
        }),
      });
      assert.equal(saved.statusCode, 303);
      assert.equal(saved.headers.location, `/books/${bookId}?updated=1`);

      const details = await database.pool.query(
        "SELECT title, author, year, description, tags, open_count FROM books WHERE id = $1",
        [bookId],
      );
      assert.deepEqual(details.rows[0], {
        title: "New title",
        author: null,
        year: null,
        description: "A & bun",
        tags: ["folk", "tale"],
        open_count: "4",
      });
      const text = await database.pool.query(
        "SELECT plain_text FROM sections WHERE book_id = $1",
        [bookId],
      );
      const anchor = await database.pool.query(
        "SELECT anchor FROM toc WHERE book_id = $1",
        [bookId],
      );
      assert.equal(text.rows[0].plain_text, "Once there was a bun.");
      assert.equal(anchor.rows[0].anchor, "start");
    } finally {
      await app.close();
      await database.close();
    }
  },
);
