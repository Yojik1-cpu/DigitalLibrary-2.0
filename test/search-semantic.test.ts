import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { readProfile } from "../src/embedding/profile.js";
import type { PassageHit } from "../src/contracts/search.js";
import { catalogPage, structuredCatalogPage, structuredSet } from "../src/search/catalog.js";
import { distinctPassages } from "../src/search/search-index.js";
import { verifyPassages } from "../src/search/passage-search.js";
import { textVersion } from "../src/search/lexical.js";
import { findBooks, findSimilar } from "../src/search/semantic.js";
import { createTestDatabase } from "./database.js";

test("a semantic link lands on the first visible character after a separator", async () => {
  const text = "😀 — спросил он вдруг.";
  const database = { async query<Row>() {
    return { rows: [{ id:"7", chapter:"IV", text }] as Row[], rowCount:1 };
  } };
  const queue = { async embed(): Promise<never> { throw new Error("Unnecessary embedding"); } };
  const passage = { position: { sectionId:"7", offset:2 }, endOffset:text.length, version:textVersion(text) };
  const hits = await verifyPassages({ database,queue }, "2", [passage]);
  assert.equal(hits?.[0].position.offset, 3);
  assert.equal(hits?.[0].snippet, "— спросил он вдруг.");
  assert.equal(passage.position.offset, 2);
  assert.equal(await verifyPassages({ database,queue }, "2", [{ ...passage, endOffset:3 }]), null);
});

test("semantic passage overlap is measured against retained results of the same book, section and version", () => {
  const hit = (a: number, b: number, match: PassageHit["match"] = "semantic"): PassageHit =>
    ({ bookId: "1", position: { sectionId: "7", offset: a }, endOffset: b, version: "v1", snippet: "дом", match });
  const ranked = [hit(0,40),hit(0,40),hit(50,90),hit(70,110),hit(95,135)];
  assert.deepEqual(distinctPassages(ranked).map(x => x.position.offset), [0,50,95]);
  assert.equal(distinctPassages([hit(0,40), {...hit(0,40),version:"v2"}, {...hit(0,40),bookId:"2"}]).length, 3);
});

test("distance and candidate settings are checked", async () => {
  const env = { OLLAMA_URL: "http://localhost", OLLAMA_MODEL: "test", EMBED_DIMENSIONS: "2", EMBED_MODEL_REVISION: "r1" };
  await assert.rejects(readProfile({ ...env, SEARCH_MAX_DISTANCE: "2.1" }));
  await assert.rejects(readProfile({ ...env, SEARCH_CANDIDATES: "0" }));
  assert.equal((await readProfile({ ...env, SEARCH_MAX_DISTANCE: "0" }))?.maxDistance, 0);
});

test("Qwen catalog retrieval embeds once and tops up from compatible available evidence", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const env = { OLLAMA_URL: "http://localhost", OLLAMA_MODEL: "qwen3-embedding:0.6b",
    EMBED_DIMENSIONS: "1024", EMBED_MODEL_REVISION: "r1" };
  const qwen = (await readProfile(env))!;
  assert.equal(qwen.maxDistance, 0.25);
  assert.equal((await readProfile({ ...env, OLLAMA_MODEL:"other" }))?.catalog, undefined);
  const profile = { id:"p", dimensions:2, maxDistance:0.25, candidates:128, catalog:qwen.catalog };
  await pool.query(`
    INSERT INTO books(title) SELECT 'Роман '||n FROM generate_series(1,6) n;
    INSERT INTO sections(book_id,ordinal,plain_text,safe_html)
      SELECT id,1,repeat('а',300),'' FROM books;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions)
      SELECT book_id,'text','ready','p',2 FROM sections;
    INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
      SELECT book_id,id,n*100,n*100+len,repeat('а',len),
        (CASE WHEN book_id=1 THEN '[0.6,0.8]' WHEN book_id=2 THEN '[1,0]'
          WHEN book_id=5 THEN '[0,1]' ELSE '[0.51,0.86]' END)::vector,'a','p',2
      FROM sections CROSS JOIN LATERAL generate_series(0,CASE WHEN book_id=3 THEN 2 ELSE 0 END) n
      CROSS JOIN LATERAL (SELECT CASE WHEN book_id=2 THEN 5 ELSE 100 END AS len) x
      WHERE book_id<6;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions,embedding,fingerprint)
      VALUES(6,'metadata','ready','p',2,'[1,0]','a');
  `);
  const calls: string[] = [];
  const deps = { database:pool, profile, queue:{ async embed(text:string) {
    calls.push(text);
    return { status:"ready" as const, vector:[1,0] };
  } } };
  const result = await findBooks(deps, "раскольников", 5);
  assert.deepEqual(result.items.map(item => item.id), ["6","1","3","4","5"]);
  assert.equal(result.items[2].passage?.position.offset, 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^Instruct: .+\nQuery:Раскольников$/);
  assert.equal((await findSimilar(deps,"2","раскольников",1)).items.length, 1);
  assert.equal(calls[1], "раскольников");

  // A single compatible remaining book is still eligible for the nearest-available fallback.
  await pool.query("DELETE FROM books WHERE id<>3");
  const fallback = await findSimilar({ ...deps, queue: { async embed() { return {status:"ready" as const,vector:[-1,0]}; } } }, "3", "anything", 128);
  assert.equal(fallback.status,"found");
  assert.equal(fallback.items.length,3, "weak real passages, fewer than five exist");
  assert.ok(fallback.items.every(h => h.bookId==="3" && h.match==="semantic"));
  assert.equal(new Set(fallback.items.map(h => h.position.offset)).size,3);
  const missing = await findBooks(deps, "Unknown Name", 5);
  assert.equal(missing.status, "found");
  assert.deepEqual(missing.items.map(x => x.id), ["3"]);
});

test("semantic ranking includes ordinary matches beyond the first page, while enforcing field and profile restrictions", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  await pool.query(`
    INSERT INTO books(title) SELECT 'Кит '||lpad(n::text,3,'0') FROM generate_series(1,100) n;
    INSERT INTO books(title) VALUES ('Якорь'),('Бриз'),('Песок'),('Остров');
    INSERT INTO sections(book_id,ordinal,plain_text,safe_html)
      SELECT id,1,'Тихий океан','' FROM books;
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
  assert.equal((await catalogPage(pool, query, "relevance", 1, 6)).total, 100);
  let calls = 0;
  const profile = { id: "p", dimensions: 2, maxDistance: 0, candidates: 128 };
  const deps = { database: pool, profile, queue: { async embed(value: string) {
    calls++; assert.equal(value,query); return { status: "ready" as const, vector: [1,0] };
  } } };
  assert.equal((await findBooks(deps, "", 2)).status, "not_found");
  assert.equal((await findSimilar(deps, "102", query, 2)).items.length, 0);
  assert.equal(calls, 0);
  const books = await findBooks(deps, query, 2);
  assert.equal(books.partial, true, "other profiles and dimensions are excluded");
  assert.equal(calls, 1);
  assert.deepEqual(books.items.map(b => b.id), ["100","101"]);
  assert.equal(books.items[0].passage?.position.offset, 0);
  assert.ok(books.items[1].passage);
  assert.deepEqual((await findSimilar(deps,"101",query,1)).items.map(h=>h.position.offset),[0]);
  const all = await findBooks(deps, query, 128);
  assert.deepEqual(all.items.map(b => b.id), ["100","101","102"]);
  assert.ok(!all.items[2].passage);
  for (const result of [{status:"timeout" as const}, {status:"ready" as const, vector:[0,0]}]) {
    const reply = await findBooks({ ...deps, queue: { async embed() { return result; } } }, query, 2);
    assert.equal(reply.status, "unavailable");
  }
  const empty = await findBooks({ ...deps, queue: { async embed() { return {status:"ready",vector:[0,1]}; } } },query,2);
  assert.equal(empty.status, "found");
  assert.deepEqual(empty.items.map(x=>x.id), ["100","101"]);
  // The expanded UI searches full text on the lexical shelf. A book past page
  // one must remain eligible on the semantic shelf, without duplicates within it.
  const criteria = { title: "Кит", content: "Тихий океан" };
  const lexicalFirst = await structuredCatalogPage(pool, criteria, "relevance", 1, 6);
  const lexicalLast = await structuredCatalogPage(pool, criteria, "relevance", 17, 6);
  assert.equal(lexicalFirst.total, 100);
  assert.ok(!lexicalFirst.items.some(b => b.id === "100"));
  assert.equal(lexicalLast.items.filter(b => b.id === "100").length, 1);
  const independent = await findBooks({ ...deps, queue: { async embed() { return {status:"ready" as const,vector:[1,0]}; } } },
    criteria.content, 5, structuredSet(criteria, false));
  assert.deepEqual(independent.items.map(b => b.id), ["100"], "ordinary page 17 and semantic rank 1");
  const scope = { sql: "SELECT id FROM books WHERE id BETWEEN $1::bigint AND $2::bigint", values: ["100","101"] };
  const scoped = await findBooks(deps, query, 5, scope);
  assert.equal(scoped.partial, false);
  assert.deepEqual(scoped.items.map(item => item.id), ["100","101"], "an ordinary hit remains eligible, but cannot escape a field scope");
  const scopedWithMetadataOnly = await findBooks(deps, query, 5, { ...scope, values: ["100","102"] });
  assert.deepEqual(scopedWithMetadataOnly.items.map(item => item.id), ["100","101"], "content scope must not rank metadata-only books");
  await pool.query("UPDATE book_search_index SET status='failed' WHERE kind='text' AND book_id=100");
  assert.equal((await findBooks(deps, query, 2, scope)).partial, true);
  await pool.query("UPDATE book_search_index SET profile='old' WHERE kind='text' AND book_id=101");
  assert.equal((await findBooks(deps, query, 2, scope)).status, "unavailable");
});
