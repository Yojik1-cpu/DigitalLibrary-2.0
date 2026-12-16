import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { EmbeddingQueue } from "../src/embedding/queue.js";
import { ollamaEmbedder } from "../src/embedding/ollama.js";

test("Ollama worker posts strings and batches without truncating, checks the entire response and recovers", async t => {
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    calls.push([req.method, req.url, body]);
    const reply = (value: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(value));
    switch (body.input) {
      case "hang": return;
      case "disconnect": req.socket.destroy(); return;
      case "context": return reply({ error: "input length exceeds the context length" }, 400);
      case "bad": return reply({ error: "invalid input" }, 400);
      case "offline": return reply({ error: "model not found" }, 404);
      case "wrong model": return reply({ model: "other", embeddings: [[1,2]] });
      case "missing": return reply({ model: "test" });
      case "dimension": return reply({ model: "test", embeddings: [[1]] });
      case "extra": return reply({ model: "test", embeddings: [[1,2],[2,1]] });
      case "zero": return reply({ model: "test", embeddings: [[0,0]] });
      case "malformed": res.end("{"); return;
    }
    reply({ model: "test", embeddings: Array.isArray(body.input) ? [[1,2],[2,1]] : [[1,2]] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ollama = { url: "http://127.0.0.1:" + address.port, model: "test", dimensions: 2, timeoutMs: 800 };
  const q = new EmbeddingQueue({ ollama, timeoutMs: 5000 });
  t.after(async () => { await q.close(); server.closeAllConnections(); server.close(); });
  assert.equal(ollamaEmbedder(ollama).capabilities.modelId, "test");
  assert.deepEqual(await q.embed("дом"), { status: "ready", vector: [1,2] });
  assert.deepEqual(await q.embedBatch(["дом", "сад"]), { status: "ready", vectors: [[1,2],[2,1]] });
  assert.deepEqual(calls, [
    ["POST", "/api/embed", { model: "test", input: "дом", truncate: false }],
    ["POST", "/api/embed", { model: "test", input: ["дом", "сад"], truncate: false }],
  ]);
  assert.equal((await q.embed("context")).status, "context-exceeded");
  assert.equal((await q.embed("offline")).status, "unavailable");
  for (const input of ["wrong model", "missing", "extra", "zero", "dimension", "bad", "malformed", "disconnect", "hang"]) {
    assert.equal((await q.embed(input)).status, "worker-error", input);
  }
  assert.equal((await q.embed("повтор")).status, "ready");
});
