import { parentPort, workerData } from "node:worker_threads";
import { unavailableEmbedder } from "./stub.js";
import { ollamaEmbedder, type OllamaConfig } from "./ollama.js";
import { isValidBatch, type Embedder, type EmbeddingResult, type EmbeddingBatchResult } from "./types.js";

export type WorkerReply = EmbeddingResult | EmbeddingBatchResult | { status: "worker-error" };

const port = parentPort;
if (!port) {
  throw new Error("The embedder must run in a worker thread");
}

const { adapterUrl, ollama } = workerData as { adapterUrl?: string; ollama?: OllamaConfig };
const embedder: Embedder = adapterUrl
  ? (await import(adapterUrl) as { default: Embedder }).default
  : ollama ? ollamaEmbedder(ollama) : unavailableEmbedder;

async function batch(input: readonly string[]): Promise<EmbeddingBatchResult> {
  if (embedder.embedBatch) return embedder.embedBatch(input);
  const vectors: (readonly number[])[] = [];
  for (const text of input) {
    const result = await embedder.embed(text);
    if (result.status !== "ready") return result;
    vectors.push(result.vector);
  }
  return { status: "ready", vectors };
}

port.on("message", async (input: string | readonly string[]) => {
  let reply: WorkerReply;
  try {
    reply = typeof input === "string" ? await embedder.embed(input) : await batch(input);
    if (reply.status === "ready") {
      const { capabilities } = embedder;
      const vectors = "vectors" in reply ? reply.vectors : [reply.vector];
      if (!capabilities.available || !isValidBatch(vectors, typeof input === "string" ? 1 : input.length, capabilities.dimensions)) {
        reply = { status: "worker-error" };
      }
    }
  } catch {
    reply = { status: "worker-error" };
  }
  port.postMessage(reply);
});
