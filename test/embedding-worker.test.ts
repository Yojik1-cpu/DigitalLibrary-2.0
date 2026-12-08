import assert from "node:assert/strict";
import test from "node:test";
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
