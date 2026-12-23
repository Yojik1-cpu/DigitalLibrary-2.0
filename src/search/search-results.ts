import { randomUUID } from "node:crypto";
import type { Passage } from "../contracts/search.js";
import type { AccessContext } from "../http/access.js";
import { textVersion } from "./lexical.js";
import type { SearchDependencies } from "./semantic.js";

export type SearchService = SearchDependencies & { results: SearchResults };
type Scope = { owner: string; context: string; query: string; profile: string; revision: string };
type Candidate = { id: string; distance?: number; passage?: Passage };
type Entry = Scope & { items: Candidate[]; partial: boolean; expires: number; displayQuery: string; primaryCount?: number };

export class SearchResults {
  private entries = new Map<string, Entry>();
  constructor(private capacity = 256, private ttl = 15 * 60_000, private now = Date.now) {}

  save(scope: Scope, items: Candidate[], partial: boolean, displayQuery = scope.query, primaryCount?: number) {
    const key = randomUUID();
    const oldest = this.entries.keys().next().value;
    if (oldest && this.entries.size >= this.capacity) this.entries.delete(oldest);
    this.entries.set(key, { ...scope, items: items.map(({ id, distance, passage }) => ({ id, distance, passage })),
      partial, displayQuery, primaryCount, expires: this.now() + this.ttl });
    return key;
  }

  read(key: string, scope: Scope, addressOnly = false) {
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= this.now()) {
      this.entries.delete(key);
      return { code: 409 } as const;
    }
    if (entry.owner !== scope.owner || entry.context !== scope.context ||
        (!addressOnly && entry.query !== scope.query)) return { code: 403 } as const;
    if (entry.profile !== scope.profile || entry.revision !== scope.revision) return { code: 409 } as const;
    return { code: 200, entry } as const;
  }

  clear() { this.entries.clear(); }
}

export function scopeFor(access: AccessContext, service: SearchService, query: string, revision: string, context = "catalog") {
  return { owner: textVersion(JSON.stringify([access.user.id, access.sessionToken])), query, revision, context,
    profile: service.profile?.id ?? "" };
}

// Invalidate on content changes, not when another embedding finishes. A result
// already pins its model via scopeFor and its ranked items via SearchResults.
export async function revisionOf({ database }: SearchDependencies, bookId?: string) {
  const { rows } = await database.query<{ revision: string }>(
    `SELECT encode(sha256(convert_to(coalesce(string_agg(
       json_build_array(b.id,b.title,b.author,b.description,b.year,b.tags,
         i.kind,i.revision)::text, E'\\n' ORDER BY b.id,i.kind),''),'UTF8')),'hex') AS revision
     FROM books b LEFT JOIN book_search_index i ON i.book_id=b.id
     WHERE $1::bigint IS NULL OR b.id=$1`, [bookId ?? null],
  );
  return rows[0].revision;
}
