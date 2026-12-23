import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { EmbeddingQueue } from "../src/embedding/queue.js";

const adapterUrl = new URL(
  import.meta.url.endsWith(".ts") ? "./fixtures/embedding-adapter.ts" : "./fixtures/embedding-adapter.js",
  import.meta.url,
);

test("the default application queue runs the unavailable provider in a real worker", async () => {
  const app = buildApp({ sessionSecret: "embedding-worker-test" });
  try {
    assert.deepEqual(await app.embeddingQueue.embed("город"), { status: "unavailable" });
  } finally {
    await app.close();
  }
  assert.deepEqual(await app.embeddingQueue.embed("город"), { status: "closed" });
});

test("the worker queue includes waiting time, recovers and leaves book requests responsive", async () => {
  const sessionSecret = "embedding-worker-test";
  const app = buildApp({
    sessionSecret,
    embeddingQueue: new EmbeddingQueue({ adapterUrl, maxQueued: 1, timeoutMs: 1_000 }),
    database: {
      async query<Row>(sql: string) {
        if (sql.includes("FROM users")) {
          return { rows: [{ id: "1", role: "reader", login: "reader" } as Row], rowCount: 1 };
        }
        if (sql.includes("FROM books")) {
          const book = { id: "1", title: "Тестовая книга", author: null, year: null, description: null, tags: [] };
          return { rows: [book as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
  });
  try {
    await app.ready();
    const queue = app.embeddingQueue;
    assert.deepEqual(await queue.embed("город"), { status: "ready", vector: [1, 5] });
    assert.deepEqual(await queue.embed("invalid"), { status: "worker-error" });
    const hung = queue.embed("hang");
    const waiting = queue.embed("never starts");
    assert.deepEqual(await queue.embed("overflow"), { status: "overloaded" });

    const response = await Promise.race([
      app.inject({
        url: "/books/1",
        headers: { cookie: `dl_session=${createSessionToken("1", sessionSecret)}` },
      }),
      hung.then(() => { throw new Error("The book request waited for the embedding deadline"); }),
    ]);
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /Тестовая книга/);
    assert.deepEqual(await hung, { status: "timeout" });
    assert.deepEqual(await waiting, { status: "timeout" });
    assert.deepEqual(await queue.embed("back"), { status: "ready", vector: [1, 4] });
    assert.deepEqual(await queue.embed("crash"), { status: "worker-error" });
    assert.deepEqual(await queue.embed("back"), { status: "ready", vector: [1, 4] });

    const runningAtShutdown = queue.embed("hang");
    const queuedAtShutdown = queue.embed("pending");
    await app.close();
    assert.deepEqual(await runningAtShutdown, { status: "closed" });
    assert.deepEqual(await queuedAtShutdown, { status: "closed" });
  } finally {
    await app.close();
  }
});

test("reader requests wait for the running batch, then yield after the interactive limit", async () => {
  const q = new EmbeddingQueue({ adapterUrl, maxQueued: 8, timeoutMs: 5000, maxInteractive: 2 });
  const log: string[] = [];
  try {
    const bg = (id: string) => q.embedBatch([id]).then(r => { assert.equal(r.status, "ready"); log.push(id); });
    const fg = (id: string) => q.embed(id).then(r => { assert.equal(r.status, "ready"); log.push(id); });
    await Promise.all([bg("b1"), bg("b2"), fg("r1"), fg("r2"), fg("r3")]);
    assert.deepEqual(log, ["b1", "r1", "r2", "b2", "r3"]);
    assert.deepEqual(await q.embedBatch(["а", "два"]), { status: "ready", vectors: [[1,1],[1,3]] });
    assert.equal((await q.embedBatch(["а", "invalid"])).status, "worker-error");
    assert.equal((await q.embedBatch(["crash"])).status, "worker-error");
    assert.equal((await q.embed("после")).status, "ready");
  } finally { await q.close(); }
});

test("zero waiting slots, reserved interactive capacity and a queued batch deadline", async () => {
  const single = new EmbeddingQueue({ adapterUrl, maxQueued: 0 });
  try {
    const active = single.embedBatch(["а"]);
    assert.equal((await single.embed("б")).status, "overloaded");
    assert.equal((await active).status, "ready");
  } finally { await single.close(); }
  const q = new EmbeddingQueue({ adapterUrl, maxQueued: 2, timeoutMs: 5000, batchTimeoutMs: 80 });
  try {
    const hung = q.embed("hang");
    const pending = q.embedBatch(["ожидание"]);
    assert.equal((await q.embedBatch(["лишний"])).status, "overloaded");
    const reader = q.embed("запрос");
    assert.equal((await pending).status, "timeout");
    await q.close();
    assert.deepEqual(await Promise.all([hung, reader]), [{ status: "closed" }, { status: "closed" }]);
  } finally { await q.close(); }
});

test("closing the queue resolves a running batch and both waiting priorities", async () => {
  const q = new EmbeddingQueue({ adapterUrl, maxQueued: 4, timeoutMs: 5000 });
  const calls = [q.embedBatch(["hang"]), q.embedBatch(["second"]), q.embed("reader")];
  await q.close();
  assert.deepEqual((await Promise.all(calls)).map(r => r.status), ["closed", "closed", "closed"]);
  assert.equal((await q.embedBatch(["late"])).status, "closed");
});

test("sustained interactive traffic leaves a turn for each waiting batch", async () => {
  const q = new EmbeddingQueue({ adapterUrl, maxQueued: 32, timeoutMs: 5000, maxInteractive: 3 });
  const order: string[] = [];
  try {
    const batches = Array.from({ length: 6 }, (_, index) => q.embedBatch(["batch"]).then(result => {
      assert.equal(result.status, "ready");
      order.push("b" + index);
    }));
    const readers = Array.from({ length: 18 }, () => q.embed("reader").then(result => {
      assert.equal(result.status, "ready");
      order.push("r");
    }));
    await Promise.all([...batches, ...readers]);
    assert.deepEqual(order.filter((_, i) => i % 4 === 0), ["b0","b1","b2","b3","b4","b5"]);
  } finally { await q.close(); }
});


test("a cold Ollama request can exceed three seconds without an empty result or duplicate requests", async () => {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    const cold = ++requests === 1;
    setTimeout(() => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model: "local-test", embeddings: [[1, 0]] }));
    }, cold ? 3_300 : 0);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const queue = new EmbeddingQueue({ maxQueued: 0, ollama: {
    url: `http://127.0.0.1:${port}`, model: "local-test", dimensions: 2, timeoutMs: 8_000,
  } });
  try {
    const cold = queue.embed("cold");
    assert.deepEqual(await queue.embed("no waiting slot"), { status: "overloaded" });
    assert.deepEqual(await cold, { status: "ready", vector: [1, 0] });
    assert.deepEqual(await queue.embed("warm"), { status: "ready", vector: [1, 0] });
    assert.equal(requests, 2, "one request per accepted query; never retry implicitly");
  } finally {
    await queue.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
