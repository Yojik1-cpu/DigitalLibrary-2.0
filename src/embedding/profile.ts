import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { estimatedBudget, type ChunkBudget } from "../search/chunks.js";
import type { OllamaConfig } from "./ollama.js";

export type SearchProfile = {
  id: string;
  dimensions: number;
  maxDistance: number;
  candidates: number;
  catalogFallback?: { minimum: number; floorDistance: number; step: number };
  catalog?: { instruction: string; maxDistance: number; singleDistance: number; minChars: number };
};

export type EmbeddingProfile = SearchProfile & {
  revision: string;
  ollama: OllamaConfig;
  budget: ChunkBudget;
  batchSize: number;
  maxInteractive: number;
  counterMode: "estimated" | "module";
};

export async function readProfile(env: NodeJS.ProcessEnv = process.env): Promise<EmbeddingProfile | null> {
  const keys = ["OLLAMA_URL", "OLLAMA_MODEL", "EMBED_MODEL_REVISION", "EMBED_DIMENSIONS", "EMBED_BATCH_SIZE",
    "EMBED_MAX_INTERACTIVE", "EMBED_COUNTER_MODULE", "EMBED_TARGET_TOKENS", "EMBED_MAX_TOKENS", "EMBED_OVERLAP_TOKENS"];
  if (!keys.some(key => env[key] !== undefined)) return null;
  function required(key: string) {
    const value = env[key]?.trim();
    if (!value) throw new Error("Missing " + key);
    return value;
  }
  function integer(key: string, fallback?: number, minimum = 1) {
    const value = env[key] === undefined && fallback !== undefined ? fallback : Number(required(key));
    if (!Number.isSafeInteger(value) || value < minimum) throw new Error("Invalid " + key);
    return value;
  }
  const url = new URL(required("OLLAMA_URL"));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid OLLAMA_URL");
  const model = required("OLLAMA_MODEL");
  const revision = required("EMBED_MODEL_REVISION");
  const dimensions = integer("EMBED_DIMENSIONS");
  const target = integer("EMBED_TARGET_TOKENS", 384);
  const max = integer("EMBED_MAX_TOKENS", 512);
  const overlap = integer("EMBED_OVERLAP_TOKENS", 64, 0);
  if (overlap >= target || target > max) throw new Error("Invalid embedding token budget");
  const maxDistance = env.SEARCH_MAX_DISTANCE === undefined ? 0.25 : Number(required("SEARCH_MAX_DISTANCE"));
  if (!(maxDistance >= 0 && maxDistance <= 2)) throw new Error("Invalid SEARCH_MAX_DISTANCE");
  const candidates = integer("SEARCH_CANDIDATES", 128);
  const minResults = integer("SEARCH_CATALOG_MIN_RESULTS", 5, 5);
  const floorSimilarity = env.SEARCH_CATALOG_FLOOR_SIMILARITY === undefined ? 0.4 : Number(required("SEARCH_CATALOG_FLOOR_SIMILARITY"));
  const distanceStep = env.SEARCH_CATALOG_STEP === undefined ? 0.05 : Number(required("SEARCH_CATALOG_STEP"));
  if (!(floorSimilarity >= 0 && floorSimilarity <= 1)) throw new Error("Invalid SEARCH_CATALOG_FLOOR_SIMILARITY");
  if (!(distanceStep >= 0.005 && distanceStep <= 1)) throw new Error("Invalid SEARCH_CATALOG_STEP");
  const modulePath = env.EMBED_COUNTER_MODULE?.trim();
  const counterMode = modulePath ? "module" : "estimated";
  let count = estimatedBudget.count;
  if (modulePath) {
    const counter = await import(pathToFileURL(resolve(modulePath)).href);
    if (typeof counter.count !== "function") throw new Error("EMBED_COUNTER_MODULE must export count(text)");
    count = text => {
      const value = counter.count(text);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid token count");
      return value;
    };
    count("Проверка");
  }
  return {
    id: JSON.stringify(["input-v1", model, revision, dimensions, counterMode, target, max, overlap]),
    revision, dimensions, maxDistance, candidates,
    catalogFallback: { minimum: minResults, floorDistance: 1 - floorSimilarity, step: distanceStep },
    // Query-side calibration only. Document vectors and in-book search keep their original profile.
    catalog: model === "qwen3-embedding:0.6b" && dimensions === 1024 ? {
      instruction: "Given a book search query, retrieve passages from literary works featuring the named character, scene or plot, including translations.",
      maxDistance: 0.505, singleDistance: 0.45, minChars: 60,
    } : undefined,
    ollama: { url: url.href, model, dimensions, timeoutMs: 30_000 },
    budget: { count, target, max, overlap },
    batchSize: integer("EMBED_BATCH_SIZE", 4),
    maxInteractive: integer("EMBED_MAX_INTERACTIVE", 8),
    counterMode,
  };
}
