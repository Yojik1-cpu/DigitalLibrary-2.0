export type EmbeddingCapabilities =
  | { available: false; modelId: null; dimensions: null }
  | { available: true; modelId: string; dimensions: number };

export type EmbeddingResult =
  | { status: "ready"; vector: readonly number[] }
  | { status: "unavailable" };

export interface Embedder {
  readonly capabilities: EmbeddingCapabilities;
  embed(text: string): Promise<EmbeddingResult>;
}

export function isValidEmbedding(vector: readonly number[], dimensions: number): boolean {
  return vector.length === dimensions &&
    vector.every(Number.isFinite) &&
    vector.some((value) => value !== 0);
}
