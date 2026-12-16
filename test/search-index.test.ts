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
    assert.ok(Array.from(chunk.text).length <= 512);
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
    const state = await database.pool.query("SELECT kind,status FROM book_search_index ORDER BY kind");
    assert.deepEqual(state.rows, [{ kind: "metadata", status: "pending" }, { kind: "text", status: "pending" }]);
    await database.pool.query("DELETE FROM books WHERE id = $1", [book.id]);
    assert.equal(await indexBook(database.pool, book.id), 0);
    assert.equal((await database.pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
    assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, 0);
  } finally {
    await database.close();
  }
});

test("budgeted chunks retain paragraphs, tails and boundaries under an injected counter", () => {
  const count = (s: string) => Array.from(s).length;
  const budget = { count, target: 384, max: 512, overlap: 64 };
  const src = ("дом у реки. ".repeat(42) + "\n\n").repeat(3) + "а".repeat(900) + "😀";
  const out = chunkSection(src, budget);
  assert.equal(out.at(-1)?.endOffset, src.length);
  assert.ok(out[0].text.endsWith("\n\n"));
  for (const [i,c] of out.entries()) {
    assert.equal(src.slice(c.startOffset,c.endOffset), c.text);
    assert.ok(count(c.text) <= 512);
    assert.doesNotMatch(c.text, /\p{Surrogate}/u);
    if (!i) continue;
    const prev = out[i-1];
    assert.ok(c.startOffset > prev.startOffset && c.startOffset <= prev.endOffset && c.endOffset > prev.endOffset);
    assert.ok(count(src.slice(c.startOffset,prev.endOffset)) <= 64);
  }
  assert.deepEqual(chunkSection("Книга", budget), [{ text: "Книга", startOffset: 0, endOffset: 5 }]);
  assert.throws(() => chunkSection("е\u0308", { ...budget, count: s => s.length, max: 1, target: 1, overlap: 0 }), /grapheme/);
  const prefixed = chunkSection("абвгдеёж", { target: 5, max: 6, overlap: 1, count: s => s.length + 2 });
  assert.ok(prefixed.every(x => x.text.length <= 4));
});

test("metadata excludes year and trims only the description at sentence boundaries", async () => {
  const { metadataInput } = await import("../src/search/metadata-input.js");
  const b = { title: " Мыс   Тихий ", author: "Ветров", year: 2000, tags: ["я", "а", "я", ""],
    description: "Берег. " + "слово ".repeat(80) + "Конец." };
  const budget = { count: (s: string) => s.length, target: 32, max: 45, overlap: 4 };
  const value = metadataInput(b, budget);
  const reordered = { ...b, year: 2020, tags: ["а", "я"] };
  assert.equal(value, metadataInput(reordered, budget));
  assert.match(value, /Мыс Тихий[\s\S]+Ветров[\s\S]+а, я[\s\S]+Берег\.$/);
  assert.ok(b.description.endsWith("Конец.") && value.length <= budget.max);
});

test("preparation reuses exact inputs after movement, preserving other sections and the active lease", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  await pool.query("INSERT INTO books(title) VALUES ('Книга')");
  const paragraph = "а".repeat(18) + "\n\n";
  await pool.query(`INSERT INTO sections(book_id,ordinal,plain_text,safe_html)
    VALUES (1,1,$1,''),(1,2,'сосед','')`, [paragraph + "Второй абзац"]);
  const budget = { count: (s: string) => s.length, target: 20, max: 21, overlap: 0 };
  await indexBook(pool, "1", budget);
  await pool.query(`UPDATE book_search_index SET profile='p',dimensions=2,status='ready' WHERE kind='text';
    UPDATE search_fragments SET embedding='[1,2]',profile='p',dimensions=2`);
  const neighbor = async () => (await pool.query("SELECT xmin,embedding FROM search_fragments WHERE section_id=2")).rows;
  const other = await neighbor();
  await indexBook(pool, "1", budget);
  assert.equal((await pool.query("SELECT status FROM book_search_index WHERE kind='text'")).rows[0].status, "ready");
  await pool.query("UPDATE sections SET plain_text=$1||plain_text WHERE id=1", ["б".repeat(18) + "\n\n"]);
  const { rows: [job] } = await pool.query(`UPDATE book_search_index SET lease_token=gen_random_uuid(),
    lease_until=now()+interval '1 minute' WHERE kind='text' RETURNING lease_token`);
  await indexBook(pool, "1", budget);
  const rows = async () => (await pool.query("SELECT start_offset,embedding FROM search_fragments WHERE section_id=1 ORDER BY start_offset")).rows;
  assert.deepEqual(await rows(), [{ start_offset: 0, embedding: null }, { start_offset: 20, embedding: "[1,2]" },
    { start_offset: 40, embedding: "[1,2]" }]);
  assert.equal((await pool.query("SELECT lease_token FROM book_search_index WHERE kind='text'")).rows[0].lease_token, job.lease_token);
  await pool.query("UPDATE sections SET plain_text=replace(plain_text,'Второй','Первый') WHERE id=1");
  await indexBook(pool, "1", budget);
  assert.equal((await rows())[2].embedding, null);
  assert.deepEqual(await neighbor(), other);
});
