import assert from "node:assert/strict";
import test from "node:test";

import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

function sqlState(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

test(
  "book schema stores two sections and cascades their rows and images",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();

    try {
      await migrate(database.pool);

      const book = await database.pool.query<{ id: string; open_count: string }>(
        `INSERT INTO books (title, author, tags)
         VALUES ('Kolobok', NULL, ARRAY['tale'])
         RETURNING id, open_count`,
      );
      const bookId = book.rows[0].id;
      assert.equal(book.rows[0].open_count, "0");

      const sections = await database.pool.query<{ id: string }>(
        `INSERT INTO sections (book_id, ordinal, title, plain_text, safe_html)
         VALUES
           ($1, 1, 'Start', 'Once there was a bun.', '<p>Once there was a bun.</p>'),
           ($1, 2, 'End', 'And that was that.', '<p>And that was that.</p>')
         RETURNING id`,
        [bookId],
      );
      const [firstSectionId, secondSectionId] = sections.rows.map((row) => row.id);

      await database.pool.query(
        `INSERT INTO toc (book_id, section_id, ordinal, title, anchor)
         VALUES
           ($1, $2, 1, 'Start', 'start'),
           ($1, $3, 2, 'End', NULL)`,
        [bookId, firstSectionId, secondSectionId],
      );
      await database.pool.query(
        `INSERT INTO images (book_id, section_id, source_path, media_type, content)
         VALUES ($1, $2, 'images/bun.png', 'image/png', $3)`,
        [bookId, firstSectionId, Buffer.from("png-bytes")],
      );

      const storedImage = await database.pool.query<{ bytes: number }>(
        `SELECT octet_length(content) AS bytes FROM images WHERE book_id = $1`,
        [bookId],
      );
      assert.equal(storedImage.rows[0].bytes, Buffer.from("png-bytes").length);

      const otherBook = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title) VALUES ('Other') RETURNING id`,
      );
      const otherBookId = otherBook.rows[0].id;

      await assert.rejects(
        () =>
          database.pool.query(
            `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
             VALUES ($1, 0, 'text', '<p>text</p>')`,
            [bookId],
          ),
        (error: unknown) => sqlState(error) === "23514",
      );
      await assert.rejects(
        () => database.pool.query(`INSERT INTO books (title) VALUES ('   ')`),
        (error: unknown) => sqlState(error) === "23514",
      );
      await assert.rejects(
        () =>
          database.pool.query(
            `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
             VALUES ($1, 1, 'again', '<p>again</p>')`,
            [bookId],
          ),
        (error: unknown) => sqlState(error) === "23505",
      );
      await assert.rejects(
        () =>
          database.pool.query(
            `INSERT INTO toc (book_id, section_id, ordinal, title)
             VALUES ($1, $2, 1, 'Wrong book')`,
            [otherBookId, firstSectionId],
          ),
        (error: unknown) => sqlState(error) === "23503",
      );

      await database.pool.query(`DELETE FROM books WHERE id = $1`, [bookId]);
      const remaining = await database.pool.query<{
        sections: string;
        images: string;
        toc: string;
      }>(
        `SELECT
           (SELECT count(*) FROM sections WHERE book_id = $1) AS sections,
           (SELECT count(*) FROM images WHERE book_id = $1) AS images,
           (SELECT count(*) FROM toc WHERE book_id = $1) AS toc`,
        [bookId],
      );
      assert.deepEqual(remaining.rows[0], {
        sections: "0",
        images: "0",
        toc: "0",
      });
    } finally {
      await database.close();
    }
  },
);
