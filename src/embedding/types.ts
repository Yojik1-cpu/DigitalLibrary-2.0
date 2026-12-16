export type EmbeddingCapabilities =
  | { available: false; modelId: null; dimensions: null }
  | { available: true; modelId: string; dimensions: number };

export type EmbeddingResult =
  | { status: "ready"; vector: readonly number[] }
  | { status: "unavailable" | "context-exceeded" };

export type EmbeddingBatchResult =
  | { status: "ready"; vectors: readonly (readonly number[])[] }
  | Exclude<EmbeddingResult, { status: "ready" }>;

export interface Embedder {
  readonly capabilities: EmbeddingCapabilities;
  embed(text: string): Promise<EmbeddingResult>;
  embedBatch?(input: readonly string[]): Promise<EmbeddingBatchResult>;
}

export function isValidEmbedding(vector: readonly number[], dimensions: number): boolean {
  return Array.isArray(vector) && vector.length === dimensions &&
    vector.every(Number.isFinite) &&
    vector.some((value) => value !== 0);
}

export function isValidBatch(value: unknown, length: number, dimensions: number): value is number[][] {
  return Array.isArray(value) && length > 0 && value.length === length &&
    value.every(vector => isValidEmbedding(vector, dimensions));
}
