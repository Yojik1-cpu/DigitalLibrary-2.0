import type { Embedder } from "./types.js";

export const unavailableEmbedder: Embedder = {
  capabilities: { available: false, modelId: null, dimensions: null },
  async embed() {
    return { status: "unavailable" };
  },
};
