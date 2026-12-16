import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { insertBook } from "../src/books/store.js";
import { mergeHits } from "../src/search/passage-search.js";
import { findText } from "../src/search/lexical.js";
import type { PassagePage } from "../src/contracts/search.js";
import { createTestDatabase } from "./database.js";
import { twoSectionBook } from "./fixtures/books.js";

test("search preserves source offsets, word order and context before indexing", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const db = await createTestDatabase();
  const pool = db.pool;
  const sessionSecret = "search-fragments-test";
  const app = buildApp({ database: pool, sessionSecret });
  t.after(async () => { await app.close(); await db.close(); });
  await migrate(pool);
  const { rows: [user, other] } = await pool.query(
    "INSERT INTO users(login,password_hash,role) VALUES ('a','unused','reader'),('b','unused','reader') RETURNING id",
  );
  const headers = { cookie: "dl_session=" + createSessionToken(user.id, sessionSecret) };
  const book = await insertBook(pool, twoSectionBook);
  const second = await insertBook(pool, twoSectionBook);
  const text = "😀 Старый\u00a0дом. Старого дома не видно. Дом очень далеко от сада.";
  assert.deepEqual(await findText(pool, book.id, "старый дом", 10), []);
  await pool.query("UPDATE sections SET plain_text=$1 WHERE id=$2", [text, book.sections[0].id]);
  const hits = await findText(pool, book.id, "старый дом", 10);
  assert.deepEqual(hits.map(h => text.slice(h.position.offset,h.endOffset)), ["Старый\u00a0дом","Старого дома"]);
  assert.equal(hits[0].position.offset, 3);
  assert.equal(hits[0].version, createHash("sha256").update(text).digest("hex"));
  for (const q of ["дом сада", "сада от", "старый дам", "дом далеко", "сада and"]) {
    assert.deepEqual(await findText(pool, book.id, q, 10), []);
  }
  assert.equal((await findText(pool, book.id, "дом старый", 1))[0].position.offset, 10);
  assert.deepEqual(await findText(pool, second.id, "старый дом", 10), []);
  const tail = "я ".repeat(298) + "Старый,\nдом. Старый дом. Е\u0308лка в саду.";
  await pool.query("UPDATE sections SET plain_text=$1 WHERE id=$2", [tail, book.sections[1].id]);
  const url = "/api/books/" + book.id + "/search?branch=lexical&q=" + encodeURIComponent("старый дом");
  const response = await app.inject({ url, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  const page = response.json<PassagePage>();
  assert.equal(page.total, 4);
  assert.deepEqual(mergeHits(page.hits, page.hits.map(hit => ({ ...hit, match: "semantic" }))), page.hits);
  const check = "/api/books/" + book.id + "/sections/" + book.sections[0].id + "?version=";
  assert.equal((await app.inject({ url: check + hits[0].version, headers })).statusCode, 200);
  assert.equal((await app.inject({ url: check + "old", headers })).statusCode, 409);
  assert.deepEqual(page.hits.map(h => h.position.sectionId),
    [book.sections[0].id, book.sections[0].id, book.sections[1].id, book.sections[1].id]);
  assert.equal(page.hits[2].position.offset, 596);
  assert.equal(page.hits[2].chapter, "End");
  assert.ok(page.hits.every(h => h.bookId === book.id && h.match === "lexical" && h.snippet.length < 240));
  const next = await app.inject({ url: url + "&page=2&size=2", headers });
  assert.deepEqual(next.json().hits, page.hits.slice(2));
  assert.equal(next.json().total, 4);
  assert.equal((await findText(pool, book.id, "елка в САДУ", 1)).length, 1);
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url: url.replace("lexical", "unknown"), headers })).statusCode, 400);
  for (const id of ["0","bad","9223372036854775808","999"]) {
    assert.equal((await app.inject({ url: "/api/books/" + id + "/search?q=a", headers })).statusCode, 404);
    assert.equal((await app.inject({ url: url + "&groupId=" + id, headers })).statusCode, 404);
  }
  const { rows: [group] } = await pool.query("INSERT INTO groups(owner_id,name) VALUES ($1,'G') RETURNING id",[user.id]);
  await pool.query("INSERT INTO group_books(group_id,book_id) VALUES ($1,$2)",[group.id,book.id]);
  const grouped = url + "&groupId=" + group.id;
  assert.equal((await app.inject({ url: grouped, headers })).statusCode, 200);
  const foreign = { cookie: "dl_session=" + createSessionToken(other.id, sessionSecret) };
  assert.equal((await app.inject({ url: grouped, headers: foreign })).statusCode, 404);
  await pool.query("DELETE FROM group_books WHERE group_id=$1", [group.id]);
  assert.equal((await app.inject({ url: grouped, headers })).statusCode, 404);
  assert.equal((await pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
});

test("blank input checks user and book without reading sections", async t => {
  const sessionSecret = "blank-search";
  const app = buildApp({ sessionSecret, database: {
    async query<Row>(sql: string) {
      assert.match(sql, /FROM (users|books) WHERE id/);
      return { rows: [{ id: "1", role: "reader" } as Row], rowCount: 1 };
    },
  } });
  t.after(() => app.close());
  const headers = { cookie: "dl_session=" + createSessionToken("1",sessionSecret) };
  const result = await app.inject({ url: "/api/books/1/search?q=%20", headers });
  assert.deepEqual(result.json(), { hits: [], total: 0, status: "not_found" });
});
