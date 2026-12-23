import { Worker } from "node:worker_threads";
import type { WorkerReply } from "./worker.js";

import type { EmbeddingResult, EmbeddingBatchResult } from "./types.js";
import type { OllamaConfig } from "./ollama.js";

type QueueFailure = { status: "timeout" | "overloaded" | "closed" | "worker-error" };
export type QueueEmbeddingResult = EmbeddingResult | QueueFailure;
export type QueueBatchResult = EmbeddingBatchResult | QueueFailure;
type Reply = WorkerReply | QueueFailure;

type QueueOptions = {
  maxQueued?: number;
  timeoutMs?: number;
  adapterUrl?: URL;
  batchTimeoutMs?: number;
  maxInteractive?: number;
  ollama?: OllamaConfig;
};

type Job = {
  input: string | readonly string[];
  deadline: number;
  timer: NodeJS.Timeout;
  resolve: (result: Reply) => void;
};

function workerEntry(): URL {
  if (!import.meta.url.endsWith(".ts")) {
    return new URL("./worker.js", import.meta.url);
  }

  // The source entry point also runs on Node versions that need tsx for TypeScript.
  const tsx = JSON.stringify(import.meta.resolve("tsx/esm/api"));
  const source = JSON.stringify(new URL("./worker.ts", import.meta.url).href);
  const parent = JSON.stringify(import.meta.url);
  const script = `import { tsImport } from ${tsx}; await tsImport(${source}, ${parent});`;
  return new URL(`data:text/javascript,${encodeURIComponent(script)}`);
}

export class EmbeddingQueue {
  private readonly maxQueued: number;
  private readonly timeoutMs: number;
  private readonly adapterUrl?: string;
  private readonly ollama?: OllamaConfig;
  private readonly batchTimeoutMs: number;
  private readonly maxInteractive: number;
  private readonly interactive: Job[] = [];
  private readonly background: Job[] = [];
  private consecutive = 0;
  private active?: Job;
  private worker?: Worker;
  private retiring?: Promise<void>;
  private closing?: Promise<void>;

  // A local Ollama model may need several seconds to load after its idle eviction.
  // The deadline still includes queue wait and worker startup. Keep explicit limits,
  // bounded slots and single-attempt semantics; do not extend the HTTP provider's budget.
  constructor({ maxQueued = 16, adapterUrl, ollama,
    timeoutMs = ollama ? Math.min(15_000, ollama.timeoutMs) : 3_000,
    batchTimeoutMs = timeoutMs, maxInteractive = 8 }: QueueOptions = {}) {
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0 ||
      !Number.isSafeInteger(maxInteractive) || maxInteractive < 1 ||
      [timeoutMs, batchTimeoutMs].some(ms => !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)) {
      throw new RangeError("Invalid embedding queue limits");
    }
    this.maxQueued = maxQueued;
    this.timeoutMs = timeoutMs;
    this.adapterUrl = adapterUrl?.href;
    this.ollama = ollama;
    this.batchTimeoutMs = batchTimeoutMs;
    this.maxInteractive = maxInteractive;
  }

  async embed(text: string): Promise<QueueEmbeddingResult> {
    const result = await this.enqueue(text);
    return "vectors" in result ? { status: "worker-error" } : result;
  }

  async embedBatch(input: readonly string[]): Promise<QueueBatchResult> {
    const result = await this.enqueue(input);
    return "vector" in result ? { status: "worker-error" } : result;
  }

  private enqueue(input: Job["input"]): Promise<Reply> {
    if (this.closing) return Promise.resolve({ status: "closed" });
    const batch = typeof input !== "string";
    const waiting = this.interactive.length + this.background.length;
    if ((this.active || this.retiring) && waiting >= this.maxQueued - (batch ? 1 : 0)) {
      return Promise.resolve({ status: "overloaded" });
    }
    const timeout = batch ? this.batchTimeoutMs : this.timeoutMs;
    return new Promise(resolve => {
      const job: Job = {
        input,
        deadline: performance.now() + timeout,
        timer: setTimeout(() => this.expire(job), timeout),
        resolve,
      };
      (batch ? this.background : this.interactive).push(job);
      this.pump();
    });
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closing = this.worker ? this.retire(this.worker) : this.retiring ?? Promise.resolve();
      this.completeActive({ status: "closed" });
      for (const job of [...this.interactive.splice(0), ...this.background.splice(0)]) {
        this.complete(job, { status: "closed" });
      }
    }
    return this.closing;
  }

  private pump(): void {
    while (!this.active && !this.retiring && !this.closing) {
      const yieldToBatch = this.background.length && this.consecutive >= this.maxInteractive;
      const job = yieldToBatch ? this.background.shift() : this.interactive.shift() ?? this.background.shift();
      if (!job) {
        return;
      }
      if (performance.now() >= job.deadline) {
        this.complete(job, { status: "timeout" });
        continue;
      }

      this.active = job;
      try {
        const worker = this.worker ?? this.startWorker();
        worker.postMessage(job.input);
      } catch {
        if (this.worker) {
          this.retire(this.worker);
        }
        this.completeActive({ status: "worker-error" });
      }
    }
  }

  private startWorker(): Worker {
    const worker = new Worker(workerEntry(), {
      workerData: { adapterUrl: this.adapterUrl, ollama: this.ollama },
      execArgv: [],
    });
    this.worker = worker;
    worker.on("message", (result: WorkerReply) => {
      const job = this.active;
      if (this.worker !== worker || !job) {
        return;
      }
      if (performance.now() >= job.deadline) {
        this.expire(job);
        return;
      }
      this.completeActive(result);
      this.pump();
    });
    const onFailure = () => {
      if (this.worker === worker) {
        this.retire(worker);
        this.completeActive({ status: "worker-error" });
      }
    };
    worker.on("error", onFailure);
    worker.on("exit", onFailure);
    return worker;
  }

  private expire(job: Job): void {
    if (job === this.active) {
      if (this.worker) {
        this.retire(this.worker);
      }
      this.completeActive({ status: "timeout" });
      this.pump();
      return;
    }

    const pending = typeof job.input === "string" ? this.interactive : this.background;
    const index = pending.indexOf(job);
    if (index !== -1) {
      pending.splice(index, 1);
      this.complete(job, { status: "timeout" });
    }
  }

  private retire(worker: Worker): Promise<void> {
    this.worker = undefined;
    const retiring = worker.terminate().then(() => undefined, () => undefined);
    this.retiring = retiring;
    void retiring.then(() => {
      this.retiring = undefined;
      this.pump();
    });
    return retiring;
  }

  private completeActive(result: Reply): void {
    const job = this.active;
    this.active = undefined;
    if (job) {
      this.consecutive = typeof job.input === "string" && this.background.length ? this.consecutive + 1 : 0;
      this.complete(job, result);
    }
  }

  private complete(job: Job, result: Reply): void {
    clearTimeout(job.timer);
    job.resolve(result);
  }
}
