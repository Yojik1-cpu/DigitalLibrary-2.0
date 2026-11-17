import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";

import { BookStoreError, insertBook } from "../src/books/store.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";
import { twoSectionBook } from "./fixtures/books.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

function sqlState(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : undefined;
}

async function rowsForTitle(pool: Pool, title: string) {
  const result = await pool.query<{
    books: string;
    sections: string;
    images: string;
    toc: string;
  }>(
    `SELECT
       (SELECT count(*) FROM books WHERE title = $1) AS books,
       (SELECT count(*) FROM sections WHERE book_id IN (SELECT id FROM books WHERE title = $1)) AS sections,
       (SELECT count(*) FROM images WHERE book_id IN (SELECT id FROM books WHERE title = $1)) AS images,
       (SELECT count(*) FROM toc WHERE book_id IN (SELECT id FROM books WHERE title = $1)) AS toc`,
    [title],
  );
  return result.rows[0];
}

test(
  "insertBook commits two sections with an image and anchors, and rolls back a partial insert",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();

    try {
      await migrate(database.pool);
      const stored = await insertBook(database.pool, twoSectionBook);

      const sections = await database.pool.query<{
        id: string;
        ordinal: number;
        plain_text: string;
      }>(
        `SELECT id, ordinal, plain_text
         FROM sections
         WHERE book_id = $1
         ORDER BY ordinal`,
        [stored.id],
      );
      const images = await database.pool.query<{
        id: string;
        source_path: string;
        section_id: string;
        bytes: number;
      }>(
        `SELECT id, source_path, section_id, octet_length(content) AS bytes
         FROM images
         WHERE book_id = $1`,
        [stored.id],
      );
      const toc = await database.pool.query<{
        id: string;
        section_id: string;
        anchor: string;
        ordinal: number;
      }>(
        `SELECT id, section_id, anchor, ordinal
         FROM toc
         WHERE book_id = $1
         ORDER BY ordinal`,
        [stored.id],
      );

      assert.deepEqual(
        sections.rows.map((row) => ({ id: row.id, ordinal: row.ordinal })),
        stored.sections,
      );
      assert.deepEqual(
        sections.rows.map((row) => row.plain_text),
        ["Once there was a bun.", "And that was that."],
      );
      assert.equal(images.rows.length, 1);
      assert.equal(images.rows[0].id, stored.images[0].id);
      assert.equal(images.rows[0].source_path, "images/bun.png");
      assert.equal(images.rows[0].section_id, stored.sections[0].id);
      assert.equal(images.rows[0].bytes, Buffer.from("png-bytes").length);
      assert.deepEqual(
        toc.rows.map((row) => ({
          id: row.id,
          sectionId: row.section_id,
          anchor: row.anchor,
        })),
        stored.toc,
      );
      assert.deepEqual(
        toc.rows.map((row) => row.anchor),
        ["start", "end"],
      );

      await assert.rejects(
        () => insertBook(database.pool, { ...twoSectionBook, title: "   " }),
        (error: unknown) => error instanceof BookStoreError,
      );
      await assert.rejects(
        () =>
          insertBook(database.pool, {
            ...twoSectionBook,
            title: "Unread",
            sections: [
              { ...twoSectionBook.sections[0], plainText: " \n\t " },
              twoSectionBook.sections[1],
            ],
          }),
        (error: unknown) => error instanceof BookStoreError,
      );
      await assert.rejects(
        () =>
          insertBook(database.pool, {
            ...twoSectionBook,
            title: "Broken",
            sections: [
              twoSectionBook.sections[0],
              { ...twoSectionBook.sections[1], ordinal: 1 },
            ],
          }),
        (error: unknown) => sqlState(error) === "23505",
      );

      assert.deepEqual(await rowsForTitle(database.pool, "   "), {
        books: "0",
        sections: "0",
        images: "0",
        toc: "0",
      });
      assert.deepEqual(await rowsForTitle(database.pool, "Unread"), {
        books: "0",
        sections: "0",
        images: "0",
        toc: "0",
      });
      assert.deepEqual(await rowsForTitle(database.pool, "Broken"), {
        books: "0",
        sections: "0",
        images: "0",
        toc: "0",
      });
      assert.equal((await rowsForTitle(database.pool, "Kolobok")).books, "1");
    } finally {
      await database.close();
    }
  },
);
