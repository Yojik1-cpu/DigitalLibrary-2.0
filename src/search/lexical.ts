import { createHash } from "node:crypto";
import type { Queryable } from "../auth.js";
import type { PassageHit, PassagePage } from "../contracts/search.js";

type Section = { id: string; ordinal: number; title: string | null; plain_text: string };
const batchSize = 8;

export function textVersion(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function words(text: string) {
  return Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu), m => ({
    from: m.index, to: m.index + m[0].length,
    value: m[0].normalize("NFKC").toLowerCase().replaceAll("ё", "е"),
  }));
}

function excerpt(text: string, start: number, end: number) {
  const left = Math.max(0, start - 55);
  const right = Math.min(text.length, left + 210, end + 100);
  const part = text.slice(left, right).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return (left ? "…" : "") + part.replace(/\s+/gu, " ") + (right < text.length ? "…" : "");
}

async function* occurrences(database: Queryable, bookId: string, query: string) {
  const phrase = words(query);
  if (!phrase.length) return;
  let ordinal = 0;
  while (true) {
    const { rows } = await database.query<Section>(
      `SELECT id, ordinal, title, plain_text FROM sections
       WHERE book_id = $1 AND ordinal > $2 ORDER BY ordinal LIMIT $3`,
      [bookId, ordinal, batchSize],
    );
    if (!rows.length) return;

    const sections = rows.map(section => ({ section, tokens: words(section.plain_text) }));
    const distinct = new Set(phrase.map(w => w.value));
    for (const { tokens } of sections) for (const token of tokens) distinct.add(token.value);
    const stems = await database.query<{ word: string; stem: string }>(
      `SELECT word, coalesce((ts_lexize('pg_catalog.russian_stem', word))[1], word) AS stem
       FROM unnest($1::text[]) AS terms(word)`, [[...distinct]],
    );
    const byWord = new Map(stems.rows.map(row => [row.word, row.stem]));
    const wanted = phrase.map(w => byWord.get(w.value));
    for (const { section, tokens } of sections) {
      // Only normalized words participate in matching. Addresses refer to the unmodified text.
      let version: string | undefined;
      for (let i = 0; i + wanted.length <= tokens.length; i++) {
        if (!wanted.every((stem, j) => stem === byWord.get(tokens[i + j].value))) continue;
        const offset = tokens[i].from;
        const endOffset = tokens[i + wanted.length - 1].to;
        version ??= textVersion(section.plain_text);
        yield {
          bookId, position: { sectionId: section.id, offset }, endOffset, version,
          chapter: section.title || "Раздел " + section.ordinal,
          match: "lexical" as const, snippet: excerpt(section.plain_text, offset, endOffset),
        };
      }
    }
    if (rows.length < batchSize) return;
    ordinal = rows[rows.length - 1].ordinal;
  }
}

export async function findText(database: Queryable, bookId: string, query: string, limit: number) {
  const hits: PassageHit[] = [];
  if (limit <= 0) return hits;
  for await (const hit of occurrences(database, bookId, query)) {
    hits.push(hit);
    if (hits.length >= limit) break;
  }
  return hits;
}

export async function textPage(
  database: Queryable, bookId: string, query: string, page: number, size: number,
): Promise<PassagePage> {
  const hits: PassageHit[] = [];
  const skip = (page - 1) * size;
  let total = 0;
  for await (const hit of occurrences(database, bookId, query)) {
    if (total >= skip && hits.length < size) hits.push(hit);
    total++;
  }
  return { hits, total, status: total ? "found" : "not_found" };
}
