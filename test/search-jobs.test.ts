import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { migrate } from "../db/migrate.js";
import { insertBook, insertBookOnClient } from "../src/books/store.js";
import { createTestDatabase } from "./database.js";
import { twoSectionBook } from "./fixtures/books.js";
import { Pool } from "pg";
import { EmbeddingQueue, type QueueBatchResult } from "../src/embedding/queue.js";
import { readProfile } from "../src/embedding/profile.js";
import { runNext } from "../src/embedding/index-jobs.js";
import { claimNextJob, finishJob, getBookIndexState, resumeIncomplete, saveBatch } from "../src/search/search-index.js";
import { indexBook } from "../src/search/index-book.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";

const options = { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set" };

test("only committed books schedule two jobs and revisions change independently", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await insertBookOnClient(client, twoSectionBook);
    assert.equal((await client.query("SELECT 1 FROM book_search_index")).rowCount, 2);
    await client.query("ROLLBACK");
  } finally { client.release(); }
  assert.equal((await pool.query("SELECT 1 FROM book_search_index")).rowCount, 0);
  const book = await insertBook(pool, twoSectionBook);
  const states = async () => (await pool.query(
    "SELECT kind,revision,status FROM book_search_index WHERE book_id=$1 ORDER BY kind", [book.id])).rows;
  const before = await states();
  assert.deepEqual(before.map(x => x.kind), ["metadata", "text"]);
  await pool.query("UPDATE books SET description='новая' WHERE id=$1", [book.id]);
  const after = await states();
  assert.notEqual(before[0].revision, after[0].revision);
  assert.deepEqual(before[1], after[1]);
  await pool.query("UPDATE books SET open_count=open_count+1 WHERE id=$1", [book.id]);
  await pool.query("UPDATE sections SET plain_text=plain_text WHERE book_id=$1", [book.id]);
  assert.deepEqual(await states(), after);
  await pool.query("UPDATE sections SET plain_text='новый текст' WHERE id=$1", [book.sections[0].id]);
  const edited = await states();
  assert.deepEqual(edited[0], after[0]);
  assert.notEqual(edited[1].revision, after[1].revision);
  await pool.query("DELETE FROM sections WHERE id=$1", [book.sections[1].id]);
  assert.notEqual((await states())[1].revision, edited[1].revision);
  await pool.query("DELETE FROM books WHERE id=$1", [book.id]);
  assert.deepEqual(await states(), []);
});

const config = {
  OLLAMA_URL: "http://127.0.0.1:11434", OLLAMA_MODEL: "test", EMBED_MODEL_REVISION: "r1",
  EMBED_DIMENSIONS: "2", EMBED_BATCH_SIZE: "1",
};

test("a server profile identifies the model revision, preparation and counter", async () => {
  assert.equal(await readProfile({}), null);
  await assert.rejects(readProfile({ OLLAMA_MODEL: "test" }), /OLLAMA_URL/);
  await assert.rejects(readProfile({ ...config, EMBED_TARGET_TOKENS: "64" }), /budget/);
  await assert.rejects(readProfile({ ...config, EMBED_DIMENSIONS: "0" }), /DIMENSIONS/);
  const a = (await readProfile(config))!;
  assert.equal(a.counterMode, "estimated");
  assert.notEqual(a.id, (await readProfile({ ...config, EMBED_MODEL_REVISION: "r2" }))!.id);
  assert.notEqual(a.id, (await readProfile({ ...config, EMBED_TARGET_TOKENS: "300" }))!.id);
});

test("concurrent claims, expired ownership and deletion reject stale writes even before preparation", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const claims = await Promise.all([claimNextJob(pool, "text"), claimNextJob(pool, "text")]);
  assert.equal(claims.filter(Boolean).length, 1);
  const a = claims.find(Boolean)!;
  assert.equal(await claimNextJob(pool, "text"), null);
  await pool.query("UPDATE book_search_index SET lease_until=now()-interval '1 second' WHERE kind='text'");
  const b = await claimNextJob(pool, "text");
  assert.ok(b);
  assert.notEqual(a.leaseToken, b.leaseToken);
  assert.equal(await finishJob(pool, a, "failed"), false);
  assert.equal(await indexBook(pool, book.id, undefined, a), 0);
  assert.equal((await pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
  assert.equal(await finishJob(pool, b, "ready"), false);
  await pool.query("DELETE FROM books WHERE id=$1", [book.id]);
  assert.equal(await finishJob(pool, b, "failed"), false);
});

test("readers can still search by words and read both sections after background indexing fails", options, async t => {
  const { pool, close } = await createTestDatabase();
  const sessionSecret = "reader-index-failure-test";
  const profile = (await readProfile(config))!;
  const app = buildApp({ database: pool, sessionSecret, searchProfile: profile });
  t.after(async () => { await app.close(); await close(); });
  await migrate(pool);
  const { rows: [reader] } = await pool.query<{ id: string }>(
    "INSERT INTO users(login,password_hash,role) VALUES ('reader','unused','reader') RETURNING id",
  );
  const book = await insertBook(pool, twoSectionBook);
  const adapter = { async embedBatch() { return { status: "timeout" as const }; } };
  for (let attempt = 0; attempt < 3; attempt++) {
    await pool.query("UPDATE book_search_index SET next_attempt_at=now() WHERE kind='text' AND book_id=$1", [book.id]);
    await runNext(pool, adapter, profile, "text");
  }
  assert.equal((await getBookIndexState(pool, book.id)).text?.status, "failed");

  const headers = { cookie: "dl_session=" + createSessionToken(reader.id, sessionSecret) };
  const get = async (url: string) => {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const matches = await get("/api/search/catalog?content=bun&branch=lexical&size=1");
  assert.equal(matches.items[0].id, book.id);
  const base = `/api/books/${book.id}`;
  const content = await get(base + "/content");
  assert.equal(content.searchAvailability, "unavailable");
  assert.equal(content.firstSectionId, book.sections[0].id);
  for (const [index, section] of book.sections.entries()) {
    const result = await get(`${base}/sections/${section.id}`);
    assert.equal(result.plainText, twoSectionBook.sections[index].plainText);
  }
});

test("one DB connection, two restarts, partial batches, retries, changed profiles and recovery", options, async t => {
  const db = await createTestDatabase();
  const pool = new Pool({ ...db.pool.options, max: 1, connectionTimeoutMillis: 1000 });
  t.after(async () => { await pool.end(); await db.close(); });
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const profile = (await readProfile(config))!;
  const calls: string[] = [];
  let fail = true;
  const adapter = { async embedBatch(input: readonly string[]): Promise<QueueBatchResult> {
    await pool.query("SELECT 1");
    calls.push(...input);
    if (fail && input[0] === twoSectionBook.sections[1].plainText) return { status: "timeout" };
    return { status: "ready", vectors: input.map(() => [1,2]) };
  } };
  const state = () => getBookIndexState(pool, book.id);
  const due = () => pool.query("UPDATE book_search_index SET next_attempt_at=now() WHERE kind='text'");
  await runNext(pool, { async embedBatch() { return { status: "overloaded" }; } }, profile, "text");
  assert.equal((await state()).text?.attempts, 0);
  assert.equal(await runNext(pool, adapter, profile, "text"), false);
  await due();
  await runNext(pool, adapter, profile, "text");
  assert.equal((await state()).text?.status, "pending");
  assert.equal((await pool.query("SELECT 1 FROM search_fragments WHERE embedding IS NOT NULL")).rowCount, 1);
  assert.equal(await runNext(pool, adapter, profile, "text"), false);
  for (let i=0; i<2; i++) {
    await due();
    await runNext(pool, adapter, profile, "text");
  }
  assert.equal((await state()).text?.status, "failed");
  assert.equal((await state()).text?.attempts, 3);
  fail = false;
  await resumeIncomplete(pool, profile);
  await runNext(pool, adapter, profile, "text");
  assert.equal((await state()).text?.status, "ready");
  assert.equal(calls.filter(s => s === twoSectionBook.sections[0].plainText).length, 1);
  assert.equal(calls.length, 5);
  await runNext(pool, adapter, null, "metadata");
  assert.equal((await state()).metadata?.status, "unavailable");
  assert.equal(await runNext(pool, adapter, null), false);
  await resumeIncomplete(pool, profile);
  await runNext(pool, adapter, profile);
  assert.equal((await state()).metadata?.status, "ready");
  assert.equal(calls.length, 6);
  assert.equal(await runNext(pool, adapter, profile), false);
  for (const dimensions of [2,3]) {
    const next = (await readProfile({ ...config, EMBED_MODEL_REVISION: "r2", EMBED_DIMENSIONS: String(dimensions) }))!;
    const changed = { async embedBatch(input: readonly string[]): Promise<QueueBatchResult> {
      calls.push(...input);
      return { status: "ready", vectors: input.map(() => Array(dimensions).fill(1)) };
    } };
    await runNext(pool, changed, next, "text");
    assert.equal((await state()).metadata?.status, "pending");
    await runNext(pool, changed, next, "metadata");
    assert.equal((await state()).metadata?.profile, next.id);
    assert.equal((await pool.query("SELECT 1 FROM search_fragments WHERE profile=$1 AND vector_dims(embedding)=$2",
      [next.id, dimensions])).rowCount, 2);
    assert.equal(await runNext(pool, changed, next), false);
  }
  assert.equal(calls.length, 12);
});

test("edits and deletion during computation discard stale results and preserve unrelated vectors", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const profile = (await readProfile(config))!;
  const ok = { async embedBatch(): Promise<QueueBatchResult> { return { status: "ready", vectors: [[1,2]] }; } };
  await runNext(pool, ok, profile, "text");
  const fragments = async () => (await pool.query("SELECT xmin,embedding FROM search_fragments ORDER BY section_id")).rows;
  const before = await fragments();
  const edit = { async embedBatch() {
    await pool.query("UPDATE books SET description='новая' WHERE id=$1", [book.id]);
    return ok.embedBatch();
  } };
  await runNext(pool, edit, profile, "metadata");
  assert.equal((await getBookIndexState(pool, book.id)).metadata?.status, "pending");
  assert.equal((await pool.query("SELECT 1 FROM book_search_index WHERE embedding IS NOT NULL")).rowCount, 0);
  await runNext(pool, ok, profile, "metadata");
  assert.deepEqual(await fragments(), before);
  await pool.query("UPDATE sections SET plain_text='новый' WHERE id=$1", [book.sections[0].id]);
  await runNext(pool, { async embedBatch() {
    await pool.query("DELETE FROM books WHERE id=$1", [book.id]);
    return ok.embedBatch();
  } }, profile, "text");
  assert.deepEqual(await fragments(), []);
  assert.equal((await pool.query("SELECT 1 FROM book_search_index")).rowCount, 0);
});

test("overflow splits the offending input at absolute UTF-16 boundaries and no-text is terminal", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const profile = (await readProfile({ ...config, EMBED_BATCH_SIZE: "4" }))!;
  const source = "😀 Дом, у реки. Длинный текст.";
  await pool.query("UPDATE sections SET plain_text=$1 WHERE id=$2", [source, book.sections[0].id]);
  const adapter = { async embedBatch(input: readonly string[]): Promise<QueueBatchResult> {
    if (input.some(x => x.length > 10)) return { status: "context-exceeded" };
    return { status: "ready", vectors: input.map(() => [1,2]) };
  } };
  await runNext(pool, adapter, profile, "text");
  const rows = (await pool.query("SELECT * FROM search_fragments WHERE section_id=$1 ORDER BY start_offset",
    [book.sections[0].id])).rows;
  assert.equal((await getBookIndexState(pool, book.id)).text?.status, "ready");
  assert.ok(rows.length > 2);
  assert.equal(rows.map(r => r.excerpt).join(""), source);
  for (const r of rows) {
    assert.equal(r.excerpt, source.slice(r.start_offset, r.end_offset));
    assert.ok(r.embedding);
    assert.doesNotMatch(r.excerpt, /\p{Surrogate}/u);
  }
  await pool.query("UPDATE sections SET plain_text='   ' WHERE book_id=$1", [book.id]);
  await runNext(pool, adapter, profile, "text");
  const state = await getBookIndexState(pool, book.id);
  assert.equal(state.hasText, false);
  assert.equal(state.text?.status, "ready");
});

test("fifty imports and an interactive request during a real worker batch", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const profile = (await readProfile(config))!;
  for (let i=0; i<50; i++) await insertBook(pool, { ...twoSectionBook, title: "Книга " + i });
  assert.equal((await pool.query("SELECT 1 FROM book_search_index WHERE status='pending'")).rowCount, 100);
  const order: string[] = [];
  let started!: () => void;
  let release!: () => void;
  const first = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const { input } = JSON.parse(raw);
    order.push(typeof input === "string" ? input : "batch");
    if (order.length === 1) { started(); await held; }
    res.end(JSON.stringify({ model: "test", embeddings: [[1,2]] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const queue = new EmbeddingQueue({ ollama: { ...profile.ollama, url: "http://127.0.0.1:" + address.port },
    timeoutMs: 5000, maxInteractive: 2 });
  const app = buildApp({ database: pool, embeddingQueue: queue, sessionSecret: "queue-test" });
  t.after(async () => { release(); await app.close(); server.closeAllConnections(); server.close(); });
  assert.equal((await app.inject("/health")).statusCode, 200);
  assert.equal(order.length, 0);
  const indexing = runNext(pool, queue, profile, "text");
  await Promise.race([first, indexing.then(() => { throw new Error("Missing first batch"); })]);
  const reader = queue.embed("читатель");
  release();
  assert.equal((await reader).status, "ready");
  await indexing;
  assert.deepEqual(order, ["batch","читатель","batch"]);
  let jobs = 1;
  while (await runNext(pool, queue, profile)) jobs++;
  assert.equal(jobs, 100);
  assert.equal(order.length, 151);
  assert.equal((await pool.query("SELECT 1 FROM book_search_index WHERE status='ready'")).rowCount, 100);
  await app.close();
  assert.equal((await pool.query("SELECT 1")).rowCount, 1);
});

test("lost acknowledgments cannot publish partial text or write after lease expiry", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const profile = (await readProfile(config))!;
  const job = await claimNextJob(pool, "text", profile);
  assert.ok(job);
  await indexBook(pool, book.id, profile.budget, job);
  const { rows } = await pool.query(
    'SELECT section_id AS "sectionId",start_offset AS start,excerpt AS text,fingerprint FROM search_fragments ORDER BY section_id');
  const [first, second] = rows;
  assert.equal(await saveBatch(pool, job, [first, { ...second, start: 5 }], [[1,2],[2,1]]), false);
  assert.equal((await pool.query("SELECT 1 FROM search_fragments WHERE embedding IS NOT NULL")).rowCount, 0);
  assert.equal(await saveBatch(pool, job, [{ ...first, fingerprint: "changed" }], [[1,2]]), false);
  assert.equal(await saveBatch(pool, job, [first], [[1,2]]), true);
  assert.equal(await finishJob(pool, job, "ready"), false);
  const expire = () => pool.query("UPDATE book_search_index SET lease_until=now()-interval '1 second' WHERE kind='text'");
  await expire();
  assert.equal(await saveBatch(pool, job, [second], [[1,2]]), false);
  const restart = await claimNextJob(pool, "text", profile);
  assert.ok(restart);
  assert.equal(await saveBatch(pool, job, [second], [[1,2]]), false);
  assert.equal(await saveBatch(pool, restart, [second], [[2,1]]), true);
  await expire();
  const calls: string[] = [];
  await runNext(pool, { async embedBatch(input) { calls.push(...input); return { status: "unavailable" }; } }, profile, "text");
  assert.deepEqual(calls, []);
  assert.equal((await getBookIndexState(pool, book.id)).text?.status, "ready");
});

test("a listening server resumes work, close releases the lease and caller pool, inject starts no loop", options, async t => {
  const { pool, close } = await createTestDatabase();
  t.after(close);
  await migrate(pool);
  const book = await insertBook(pool, twoSectionBook);
  const profile = (await readProfile(config))!;
  const sessionSecret = "job-test";
  const adapterUrl = new URL(import.meta.url.endsWith(".ts")
    ? "./fixtures/embedding-adapter.ts" : "./fixtures/embedding-adapter.js", import.meta.url);
  const queue = new EmbeddingQueue({ adapterUrl, timeoutMs: 5000 });
  const app = buildApp({ database: pool, sessionSecret, embeddingQueue: queue, indexing: profile });
  let started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  queue.embedBatch = () => { started(); return EmbeddingQueue.prototype.embedBatch.call(queue, ["hang"]); };
  try {
    assert.equal((await app.inject("/health")).statusCode, 200);
    assert.equal((await pool.query("SELECT 1 FROM book_search_index WHERE lease_token IS NOT NULL")).rowCount, 0);
    await app.listen({ port: 0, host: "127.0.0.1" });
    await Promise.race([active, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("Missing dispatcher")), 4500).unref();
    })]);
  } finally { await app.close(); }
  assert.equal((await pool.query("SELECT 1 FROM book_search_index WHERE lease_token IS NOT NULL")).rowCount, 0);
  assert.equal((await getBookIndexState(pool, book.id)).metadata?.status, "pending");
  const next = buildApp({ database: pool, sessionSecret, indexing: profile, embeddingQueue: new EmbeddingQueue({ adapterUrl }) });
  try {
    await next.listen({ port: 0, host: "127.0.0.1" });
    const deadline = Date.now() + 5000;
    while ((await getBookIndexState(pool, book.id)).text?.status !== "ready") {
      assert.ok(Date.now() < deadline, "Server did not resume both jobs");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await getBookIndexState(pool, book.id)).metadata?.status, "ready");
  } finally { await next.close(); }
});
