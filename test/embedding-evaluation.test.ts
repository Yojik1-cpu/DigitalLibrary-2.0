import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, scoreCase, percentile, recallAt } from "../scripts/evaluate-embedder.js";

test("recall distinguishes one edition from the complete top three", () => {
  const expected = ["ru", "en1", "en2"];
  assert.equal(recallAt(expected, ["en2", "ru", "en1"], 3), 1);
  assert.equal(recallAt(expected, ["en1", "en1", "other", "ru"], 3), 1/3);
  assert.equal(recallAt(expected, [], 5), 0);
  assert.equal(recallAt([], [], 3), null);
});

test("evaluation scores unique IDs and uses nearest-rank percentiles", () => {
  assert.deepEqual(scoreCase(["b"],["a","b","b"]),{hit1:0,hit5:1,falsePositive:0});
  assert.deepEqual(scoreCase(["b","a"],["a","b"]),{hit1:1,hit5:1,falsePositive:0});
  assert.deepEqual(scoreCase([],["a"]),{hit1:0,hit5:0,falsePositive:1});
  assert.deepEqual(scoreCase([],[]),{hit1:0,hit5:0,falsePositive:0});
  assert.equal(scoreCase(["b"],["a","a","a","a","a","b"]).hit5,1);
  assert.equal(percentile([8,2,7,10,3],0.5),7);
  assert.equal(percentile([8,2,7,10,3],0.95),10);
  assert.throws(() => percentile([],0.5));
});

test("two isolated fake runs agree on IDs, calls, positions and scores", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  async function run() {
    const report = await evaluate({ mode:"fake", cases:"test/fixtures/embedding-cases.json", runs:1 });
    assert.equal(report.mode,"fake");
    assert.equal(report.corpusSha256.length,64);
    assert.ok(report.index.fragments > 0 && report.queue.completedBatches > 0);
    assert.equal(report.queue.errors.length,0);
    assert.ok(report.cases.some(row => row.overlap.length));
    for (const row of report.cases) {
      assert.equal(row.calls,1);
      if (row.expected.length) {
        assert.equal(row.falsePositive,0,row.id);
        assert.equal(row.hit5,1,row.id);
      } else {
        // A nonblank clue with no labeled match still shows five nearest books.
        // Keep the evaluator honest: fallback is not evidence of a true positive.
        assert.equal(row.fastIds.length,0,row.id);
        assert.equal(new Set(row.actual).size,5,row.id);
        assert.equal(row.hit5,0,row.id);
        assert.equal(row.falsePositive,1,row.id);
      }
      if (row.place) assert.equal(row.placeHit,true,row.id);
    }
    return report.cases.map(({ fastMs, semanticMs, ...result }) => result);
  }
  assert.deepEqual(await run(),await run());
});
