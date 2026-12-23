import type { Passage } from "../contracts/search.js";
import { textVersion } from "./lexical.js";
import { findSimilar, type SearchDependencies } from "./semantic.js";
import type { PassageHit } from "../contracts/search.js";

// Reader shelves are independent: an exact quote must not hide a related passage.
export async function semanticPassages(service: SearchDependencies, bookId: string, query: string) {
  return findSimilar(service, bookId, query, service.profile?.candidates ?? 0, true);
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
