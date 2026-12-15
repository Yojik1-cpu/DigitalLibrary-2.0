import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { readProfile } from "../src/embedding/profile.js";
import type { PassageHit } from "../src/contracts/search.js";
import { catalogPage, lexicalSet } from "../src/search/catalog.js";
import { mergeHits } from "../src/search/passage-search.js";
import { findBooks, findSimilar } from "../src/search/semantic.js";
import { createTestDatabase } from "./database.js";

test("exact addresses take precedence and overlap is measured against retained results only", () => {
  const hit = (a: number, b: number, match: PassageHit["match"] = "semantic"): PassageHit =>
    ({ bookId: "1", position: { sectionId: "7", offset: a }, endOffset: b, version: "v1", snippet: "дом", match });
  const exact = [hit(5,8,"lexical"),hit(200,203,"lexical")];
  const ranked = [hit(0,40),hit(50,90),hit(70,110),hit(95,135)];
  assert.deepEqual(mergeHits([...exact, exact[0]], ranked).map(x => x.position.offset), [5,200,50,95]);
  assert.equal(mergeHits(exact, [{...hit(0,40),version:"v2"}, {...hit(0,40),bookId:"2"}]).length, 4);
});

test("distance and candidate settings are checked", async () => {
  const env = { OLLAMA_URL: "http://localhost", OLLAMA_MODEL: "test", EMBED_DIMENSIONS: "2", EMBED_MODEL_REVISION: "r1" };
  await assert.rejects(readProfile({ ...env, SEARCH_MAX_DISTANCE: "2.1" }));
  await assert.rejects(readProfile({ ...env, SEARCH_CANDIDATES: "0" }));
  assert.equal((await readProfile({ ...env, SEARCH_MAX_DISTANCE: "0" }))?.maxDistance, 0);
});

test("one vector searches both sources, skipping all 100 fast books before limiting and incompatible profiles", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  await pool.query(`
    INSERT INTO books(title) SELECT 'Кит '||n FROM generate_series(1,100) n;
    INSERT INTO books(title) VALUES ('Якорь'),('Бриз'),('Песок'),('Остров');
    INSERT INTO sections(book_id,ordinal,plain_text,safe_html)
      SELECT id,1,'Тихий океан','' FROM books WHERE id >= 100;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions)
      SELECT book_id,'text','ready','p',2 FROM sections WHERE book_id IN (100,101);
    INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
      SELECT book_id,id,0,5,'Тихий','[1,0]','a','p',2 FROM sections WHERE book_id IN (100,101);
    INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
      SELECT book_id,id,6,11,'океан','[1,0]','b','p',2 FROM sections WHERE book_id=101;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions,embedding,fingerprint) VALUES
      (101,'metadata','ready','p',2,'[1,0]','a'), (102,'metadata','ready','p',2,'[1,0]','b'),
      (103,'metadata','ready','p',3,'[1,0,0]','c'), (104,'metadata','ready','other',2,'[1,0]','d');
  `);
  const query = "Кит";
  const set = await lexicalSet(pool, query);
  assert.equal((await catalogPage(pool, query, "relevance", 1, 6)).total, 100);
  let calls = 0;
  const profile = { id: "p", dimensions: 2, maxDistance: 0, candidates: 128 };
  const deps = { database: pool, profile, queue: { async embed(value: string) {
    calls++; assert.equal(value,query); return { status: "ready" as const, vector: [1,0] };
  } } };
  assert.equal((await findBooks(deps, "", 2, set)).status, "not_found");
  assert.equal((await findSimilar(deps, "102", query, 2)).items.length, 0);
  assert.equal(calls, 0);
  const books = await findBooks(deps, query, 2, set);
  assert.equal(calls, 1);
  assert.deepEqual(books.items.map(b => b.id), ["101","102"]);
  assert.equal(books.items[0].passage?.position.offset, 0);
  assert.ok(!books.items[1].passage);
  assert.deepEqual((await findSimilar(deps,"101",query,1)).items.map(h=>h.position.offset),[0]);
  const all = await findBooks(deps, query, 128, set);
  assert.equal(all.items.length, 2);
  for (const result of [{status:"timeout" as const}, {status:"ready" as const, vector:[0,0]}]) {
    const reply = await findBooks({ ...deps, queue: { async embed() { return result; } } }, query, 2, set);
    assert.equal(reply.status, "unavailable");
  }
  const empty = await findBooks({ ...deps, queue: { async embed() { return {status:"ready",vector:[0,1]}; } } },query,2,set);
  assert.equal(empty.status, "not_found");
});
