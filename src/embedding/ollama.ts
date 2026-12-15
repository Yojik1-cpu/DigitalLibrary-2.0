import { isValidBatch, type Embedder, type EmbeddingBatchResult } from "./types.js";

export type OllamaConfig = { url: string; model: string; dimensions: number; timeoutMs: number };

async function requestVectors(config: OllamaConfig, input: string | readonly string[]): Promise<EmbeddingBatchResult> {
  const response = await fetch(new URL("/api/embed", config.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: config.model, input, truncate: false }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const result = await response.json() as { error?: unknown; model?: unknown; embeddings?: unknown };
  if (!response.ok) {
    if (typeof result?.error === "string" && /input (?:length )?exceeds (?:the )?(?:maximum )?context (?:length|window)|input is too long/i.test(result.error)) {
      return { status: "context-exceeded" };
    }
    if (response.status === 404) return { status: "unavailable" };
    throw new Error("Ollama HTTP " + response.status);
  }
  const length = typeof input === "string" ? 1 : input.length;
  if (result?.model !== config.model || !isValidBatch(result.embeddings, length, config.dimensions)) {
    throw new Error("Invalid Ollama embedding response");
  }
  return { status: "ready", vectors: result.embeddings };
}

export function ollamaEmbedder(config: OllamaConfig): Embedder {
  return {
    capabilities: { available: true, modelId: config.model, dimensions: config.dimensions },
    async embed(text) {
      const result = await requestVectors(config, text);
      if (result.status !== "ready") return result;
      return { status: "ready", vector: result.vectors[0] };
    },
    embedBatch: input => requestVectors(config, input),
  };
}
