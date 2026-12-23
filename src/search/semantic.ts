import type { Queryable } from "../auth.js";
import type { PassageHit } from "../contracts/search.js";
import type { SearchProfile } from "../embedding/profile.js";
import type { EmbeddingQueue } from "../embedding/queue.js";
import { isValidEmbedding } from "../embedding/types.js";
import type { CatalogSet } from "./catalog.js";
import { getBookIndexState, selectNearest, selectNearestBooks, type RankedBook } from "./search-index.js";

export type SearchDependencies = {
  database: Queryable;
  queue: Pick<EmbeddingQueue, "embed">;
  profile?: SearchProfile | null;
};

type Result<T> = {
  items: T[];
  status: "found" | "not_found" | "indexing" | "unavailable";
  partial: boolean;
  reason?: "timeout" | "overloaded" | "offline" | "failed";
};

export async function textAvailability({ database, profile }: SearchDependencies, bookId: string) {
  if (!profile) return "unavailable";
  const { text, hasText } = await getBookIndexState(database, bookId);
  if (!hasText) return "no_text";
  if (!text || text.status === "pending") return "pending";
  return text.status === "ready" && text.profile === profile.id && text.dimensions === profile.dimensions
    ? "ready" : "unavailable";
}

async function search<T>(
  deps: SearchDependencies, query: string, bookId: string | null,
  select: (vector: readonly number[], profile: SearchProfile) => Promise<T[]>, scope?: CatalogSet,
): Promise<Result<T>> {
  const { profile, database, queue } = deps;
  const empty = { items: [], partial: false };
  if (!query.trim()) return { ...empty, status: "not_found" };
  if (!profile) return { ...empty, status: "unavailable", reason: "offline" };
  let partial = false;
  if (bookId) {
    const state = await textAvailability(deps, bookId);
    if (state === "pending") return { ...empty, status: "indexing" };
    if (state === "no_text") return { ...empty, status: "not_found" };
    if (state !== "ready") return { ...empty, status: "unavailable", reason: "failed" };
  } else {
    const scoped = scope?.sql.replace(/\$(\d+)/g, (_, n) => "$" + (Number(n) + 2));
    const { rows: [state] } = await database.query<{ ready: boolean; pending: boolean; failed: boolean }>(
      `SELECT bool_or(status='ready' AND profile=$1 AND dimensions=$2) AS ready,
        bool_or(status='pending') AS pending,
        bool_or(status IN ('failed','unavailable') OR
          (status='ready' AND (profile IS DISTINCT FROM $1 OR dimensions IS DISTINCT FROM $2))) AS failed
       FROM book_search_index j
       ${scoped ? `WHERE kind='text' AND j.book_id IN (SELECT id FROM (${scoped}) AS scope)` : ""}`, [profile.id, profile.dimensions, ...(scope?.values ?? [])],
    );
    partial = !!state.pending || !!(state.ready && state.failed);
    if (!state.ready) {
      if (state.failed) return { ...empty, partial, status: "unavailable", reason: "failed" };
      return { ...empty, partial, status: partial ? "indexing" : "not_found" };
    }
  }
  const instruction = !bookId && profile.catalog?.instruction;
  const answer = await queue.embed(instruction ? catalogInput(query, instruction) : query);
  if (answer.status !== "ready" || !isValidEmbedding(answer.vector, profile.dimensions)) {
    const reason = answer.status === "timeout" || answer.status === "overloaded" ? answer.status
      : answer.status === "unavailable" ? "offline" : "failed";
    return { ...empty, partial, status: "unavailable", reason };
  }
  const items = await select(answer.vector, profile);
  return { items, partial, status: items.length ? "found" : "not_found" };
}

function catalogInput(query: string, instruction: string) {
  const text = query.trim();
  // A standalone name typed in lowercase can otherwise lose its translations.
  const normalized = /^\p{Ll}+$/u.test(text) ? text.replace(/^\p{Ll}/u, c => c.toUpperCase()) : text;
  return `Instruct: ${instruction}\nQuery:${normalized}`;
}

export function findBooks(deps: SearchDependencies, query: string, limit: number, scope?: CatalogSet) {
  return search<RankedBook>(deps, query, null, (vector, profile) =>
    selectNearestBooks(deps.database, vector, profile, limit, query, scope), scope);
}

export function findSimilar(deps: SearchDependencies, bookId: string, query: string, limit: number, includeAdditional = false) {
  return search<PassageHit & { additional: boolean }>(deps, query, bookId, (vector, profile) =>
    selectNearest(deps.database, bookId, vector, profile, limit, includeAdditional));
}
