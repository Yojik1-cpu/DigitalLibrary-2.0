import { parentPort, workerData } from "node:worker_threads";
import { unavailableEmbedder } from "./stub.js";
import { isValidEmbedding, type Embedder, type EmbeddingResult } from "./types.js";

export type WorkerReply = EmbeddingResult | { status: "worker-error" };

const port = parentPort;
if (!port) {
  throw new Error("The embedder must run in a worker thread");
}

const { adapterUrl } = workerData as { adapterUrl?: string };
const embedder: Embedder = adapterUrl
  ? (await import(adapterUrl) as { default: Embedder }).default
  : unavailableEmbedder;

port.on("message", async (text: string) => {
  let reply: WorkerReply;
  try {
    reply = await embedder.embed(text);
    if (reply.status === "ready") {
      const { capabilities } = embedder;
      if (!capabilities.available || !isValidEmbedding(reply.vector, capabilities.dimensions)) {
        reply = { status: "worker-error" };
      }
    }
  } catch {
    reply = { status: "worker-error" };
  }
  port.postMessage(reply);
});
