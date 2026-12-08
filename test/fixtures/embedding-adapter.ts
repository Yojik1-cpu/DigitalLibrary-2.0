import type { Embedder } from "../../src/embedding/types.js";

const adapter: Embedder = {
  capabilities: { available: true, modelId: "test-worker", dimensions: 2 },
  async embed(text) {
    switch (text) {
      case "hang":
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        break;
      case "crash":
        process.exit(1);
      case "invalid":
        return { status: "ready", vector: [0, 0] };
    }
    return { status: "ready", vector: [1, text.length] };
  },
};

export default adapter;
