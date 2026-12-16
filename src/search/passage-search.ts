import type { Passage } from "../contracts/search.js";
import { findText, textVersion } from "./lexical.js";
import { findSimilar, type SearchDependencies } from "./semantic.js";
import type { PassageHit } from "../contracts/search.js";

function sameSection(a: PassageHit, b: PassageHit) {
  return a.bookId === b.bookId && a.version === b.version && a.position.sectionId === b.position.sectionId;
}

export function mergeHits(exact: PassageHit[], ranked: PassageHit[]): PassageHit[] {
  const keys = new Set<string>();
  const quotes = exact.filter(hit => {
    const key = [hit.bookId, hit.version, hit.position.sectionId, hit.position.offset, hit.endOffset].join(":");
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  const retained: PassageHit[] = [];
  for (const hit of ranked) {
    const start = hit.position.offset;
    if (quotes.some(q => sameSection(q, hit) && start <= q.position.offset && q.endOffset <= hit.endOffset)) continue;
    if (retained.some(other => {
      const left = other.position.offset;
      const overlap = Math.min(hit.endOffset, other.endOffset) - Math.max(start, left);
      return sameSection(hit, other) && 2 * overlap >= Math.min(hit.endOffset - start, other.endOffset - left);
    })) continue;
    retained.push(hit);
  }
  return quotes.concat(retained);
}

export async function semanticPassages(service: SearchDependencies, bookId: string, query: string) {
  const result = await findSimilar(service, bookId, query, service.profile?.candidates ?? 0);
  if (!result.items.length) return result;
  const quotes = await findText(service.database, bookId, query, Number.MAX_SAFE_INTEGER);
  const items = mergeHits(quotes, result.items).filter(hit => hit.match === "semantic");
  return { ...result, items, status: items.length ? "found" : "not_found" };
}

export async function verifyPassages({ database }: SearchDependencies, bookId: string, passages: Passage[]) {
  if (!passages.length) return [];
  const { rows } = await database.query<{ id: string; chapter: string; text: string }>(
    `SELECT id,coalesce(title,'Раздел '||ordinal) AS chapter,plain_text AS text
     FROM sections WHERE book_id=$1 AND id=ANY($2::bigint[])`,
    [bookId, passages.map(p => p.position.sectionId)],
  );
  const sections = new Map(rows.map(s => [s.id, { ...s, version: textVersion(s.text) }]));
  const hits: PassageHit[] = [];
  for (const { position, endOffset, version } of passages) {
    const section = sections.get(position.sectionId);
    const start = position.offset;
    if (!section || section.version !== version || !Number.isInteger(start) || !Number.isInteger(endOffset) ||
        start < 0 || start >= endOffset || endOffset > section.text.length ||
        [start, endOffset].some(i => /[\uDC00-\uDFFF]/.test(section.text.charAt(i)))) return null;
    // Overlapping chunks can start on whitespace, which has no glyph in the reader.
    const excerpt = section.text.slice(start, endOffset).trimStart();
    if (!excerpt) return null;
    hits.push({ bookId, position: { ...position, offset: endOffset - excerpt.length },
      endOffset, version, chapter: section.chapter, match: "semantic",
      snippet: Array.from(excerpt).slice(0, 210).join("") });
  }
  return hits;
}
