import assert from "node:assert/strict";
import test from "node:test";
import { unavailableEmbedder } from "../src/embedding/stub.js";
import { isValidBatch, isValidEmbedding, type Embedder } from "../src/embedding/types.js";

test("the production stub exposes unavailable capabilities and produces no vector", async () => {
  assert.deepEqual(unavailableEmbedder.capabilities, {
    available: false, modelId: null, dimensions: null,
  });
  assert.deepEqual(await unavailableEmbedder.embed("море"), { status: "unavailable" });
});

test("the contract accepts a deterministic test adapter and validates shape and values", async () => {
  let calls = 0;
  const fake: Embedder = {
    capabilities: { available: true, modelId: "test", dimensions: 2 },
    async embed(text) {
      calls += 1;
      return { status: "ready", vector: [1, text.length] };
    },
  };
  const result = await fake.embed("море");
  assert.deepEqual(result, await fake.embed("море"));
  assert.equal(calls, 2);
  assert.equal(result.status, "ready");
  assert.ok(isValidEmbedding(result.vector, 2));
  assert.equal(isValidEmbedding(result.vector, 8), false);
  assert.equal(isValidEmbedding([1, Number.NaN], 2), false);
  assert.equal(isValidEmbedding([1, Number.POSITIVE_INFINITY], 2), false);
  assert.equal(isValidEmbedding([0, 0], 2), false);
});

test("batch validation checks every row, norm and count", () => {
  assert.ok(isValidBatch([[1, 0], [2, 1]], 2, 2));
  for (const bad of [[1], [1,2,3], [0,0], [1,NaN], null, "ab"]) {
    assert.equal(isValidBatch([[1, 0], bad], 2, 2), false);
  }
  assert.equal(isValidBatch([[1, 0]], 2, 2), false);
});
