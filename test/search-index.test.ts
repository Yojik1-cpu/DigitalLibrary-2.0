import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { chunkSection } from "../src/search/chunks.js";
import { indexBook } from "../src/search/index-book.js";
import { createTestDatabase } from "./database.js";

const text = "а".repeat(599) + "😀 море " + "глава ".repeat(110);

test("chunks preserve UTF-16 offsets, overlap, and intact emoji", () => {
  const chunks = chunkSection(text);
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunkSection(text), chunks);
  assert.deepEqual(chunkSection("\n \t"), []);
  for (const [index, chunk] of chunks.entries()) {
    assert.equal(chunk.text, text.slice(chunk.startOffset, chunk.endOffset));
    assert.ok(chunk.text.length <= 600);
    assert.doesNotMatch(chunk.text, /\p{Surrogate}/u);
    if (index > 0) {
      assert.ok(chunk.startOffset < chunks[index - 1].endOffset);
    }
  }
});

test("the fragment index is searchable, repeatable, and cascades on deletion", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  try {
    await migrate(database.pool);
    const { rows: [book] } = await database.pool.query<{ id: string }>(
      "INSERT INTO books (title) VALUES ('Тестовая книга') RETURNING id",
    );
    await database.pool.query(
      `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
       VALUES ($1, 1, $2, ''), ($1, 2, '   ', '')`,
      [book.id, text],
    );
    const expected = chunkSection(text).length;
    const counts = await Promise.all([
      indexBook(database.pool, book.id),
      indexBook(database.pool, book.id),
    ]);
    assert.deepEqual(counts, [expected, expected]);
    const fragments = await database.pool.query<{
      start_offset: number; end_offset: number; excerpt: string; embedding: unknown;
    }>("SELECT * FROM search_fragments WHERE book_id = $1 ORDER BY start_offset", [book.id]);
    assert.equal(fragments.rowCount, expected);
    for (const fragment of fragments.rows) {
      assert.equal(fragment.excerpt, text.slice(fragment.start_offset, fragment.end_offset));
      assert.equal(fragment.embedding, null);
    }
    const matches = await database.pool.query(
      "SELECT 1 FROM search_fragments WHERE document @@ plainto_tsquery('simple', 'море')",
    );
    assert.ok(matches.rowCount);
    const state = await database.pool.query("SELECT status FROM book_search_index");
    assert.deepEqual(state.rows, [{ status: "pending" }]);
    await database.pool.query("DELETE FROM books WHERE id = $1", [book.id]);
    assert.equal(await indexBook(database.pool, book.id), 0);
    assert.equal((await database.pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
    assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, 0);
  } finally {
    await database.close();
  }
});
