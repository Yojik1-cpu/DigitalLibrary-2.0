import type { Passage } from "../contracts/search.js";
import type { Queryable } from "../auth.js";
import { catalogTokens, oneEdit, splitCatalogQuery } from "./split-query.js";

export type CatalogSort = "alphabetical" | "relevance";

export type CatalogBook = {
  id: string;
  title: string;
  author: string | null;
  year: number | null;
  matchReason?: string;
  passage?: Passage;
};

type Candidate = {
  word: string;
  token: string;
  field: "title" | "author" | "tag";
};

export async function lexicalSet(database: Queryable, query: string) {
  const tokens = catalogTokens(query);
  const words = [...new Set(tokens)];
  const { rows } = await database.query<Candidate>(
    `WITH fuzzy AS (
       SELECT DISTINCT q.word, t.token, t.field, similarity(t.token, q.word) AS score
       FROM unnest($1::text[]) q(word)
       JOIN catalog_terms t ON t.token % q.word AND t.token <> q.word
       WHERE t.field IN ('title','author') AND q.word ~ '^[[:alpha:]]{5,}$'
         AND abs(length(t.token) - length(q.word)) <= 1
       ORDER BY score DESC, q.word, t.token, t.field LIMIT 128
     )
     SELECT word, token, field FROM fuzzy
     UNION ALL
     SELECT DISTINCT token, token, field FROM catalog_terms
     WHERE token = ANY($1) AND field IN ('title','author','tag')`,
    [words],
  );
  const exact = rows.filter(r => r.word === r.token);
  const edits = rows.filter(r => oneEdit(r.word, r.token));
  const known = (field: Candidate["field"]) => exact.filter(r => r.field === field).map(r => r.word);
  const authors = known("author");
  const { filters } = splitCatalogQuery(query, {
    title: known("title"), author: authors, tag: known("tag"),
  });
  // An author alone remains searchable. In a mixed query the other words must match.
  const other = tokens.filter(word => !authors.includes(word));
  const soft = filters.author && other.length ? authors : [];
  const subject = soft.length ? other : tokens;
  return {
    values: [words, soft, edits.map(e => e.word), edits.map(e => e.token),
      subject.join(" "), tokens.join(" ")],
    sql: `WITH input AS MATERIALIZED (
            SELECT word, catalog_stem(word) AS stem, word = ANY($2::text[]) AS optional
            FROM unnest($1::text[]) q(word)
          ), matches AS (
            SELECT t.book_id, q.word, t.field,
                   CASE WHEN t.token = q.word THEN 0
                        WHEN t.stem = q.stem THEN 1 ELSE 2 END AS cost
            FROM input q JOIN catalog_terms t ON
              t.token = q.word OR
              (q.word !~ '^[0-9]+$' AND (t.stem = q.stem OR (length(q.word) >= 2 AND t.token LIKE '%' || q.word || '%')))
            UNION ALL
            SELECT t.book_id, e.word, t.field, 3
            FROM unnest($3::text[], $4::text[]) e(word, token)
            JOIN catalog_terms t ON t.token = e.token AND t.field IN ('title','author')
          ), per_word AS (
            SELECT book_id, word, min(cost) AS cost,
                   bool_or(field = 'author') AS author_hit, bool_or(field = 'tag') AS tag_hit
            FROM matches GROUP BY book_id, word
          ), hits AS (
            SELECT book_id, count(*) FILTER (WHERE NOT optional) AS matched,
                   count(*) FILTER (WHERE cost = 3) AS edits, max(cost) AS cost,
                   bool_or(author_hit) AS author_hit, bool_or(tag_hit) AS tag_hit
            FROM per_word JOIN input USING(word) GROUP BY book_id
          )
          SELECT b.id, h.author_hit, h.tag_hit,
            CASE WHEN catalog_normalize(b.title) = $5 AND h.author_hit THEN 600
                 WHEN catalog_normalize(b.title) = $5 THEN 500
                 WHEN strpos(' ' || $6 || ' ', ' ' || catalog_normalize(b.title) || ' ') > 0 THEN 450
                 WHEN strpos(catalog_normalize(b.title), $5) > 0 THEN 400
                 ELSE 300 - 40 * h.cost END + CASE WHEN h.author_hit THEN 10 ELSE 0 END AS rank
          FROM hits h JOIN books b ON b.id = h.book_id
          WHERE (h.matched = (SELECT count(*) FROM input WHERE NOT optional) AND h.edits <= 2)
             OR strpos(' ' || $6 || ' ', ' ' || catalog_normalize(b.title) || ' ') > 0`,
  };
}


export type CatalogCriteria = {
  title?: string;
  author?: string;
  content?: string;
  tag?: string;
  description?: string;
  year?: string;
  contentMode?: "words" | "phrase";
};

export type CatalogSet = { sql: string; values: unknown[] };

// Every populated field is an independent AND condition. Metadata words can
// match word forms or prefixes, but never migrate into another field.
export function structuredSet(criteria: CatalogCriteria, includeContent = true): CatalogSet {
  const values: unknown[] = [];
  const param = (value: unknown) => "$" + values.push(value);
  const conditions: string[] = [];
  const scores: string[] = [];
  for (const field of ["title", "author", "tag", "description"] as const) {
    const value = criteria[field];
    if (!value) continue;
    const tokens = [...new Set(catalogTokens(value))];
    if (!tokens.length) { conditions.push("false"); continue; }
    const p = param(tokens);
    conditions.push(`NOT EXISTS (
      SELECT 1 FROM unnest(${p}::text[]) q(word)
      WHERE NOT EXISTS (
        SELECT 1 FROM catalog_terms t WHERE t.book_id=b.id AND t.field='${field}'
          AND (t.token=q.word OR (q.word !~ '^[0-9]+$' AND
            (t.stem=catalog_stem(q.word) OR (length(q.word)>=2 AND t.token LIKE q.word||'%'))))
      )
    )`);
    if (field === "title" || field === "author") {
      const phrase = param(tokens.join(" "));
      scores.push(`CASE WHEN catalog_normalize(b.${field})=${phrase} THEN 10 ELSE 0 END`);
    }
  }
  if (criteria.year) conditions.push("b.year=" + param(criteria.year) + "::int");
  let contentJoin = "";
  let contentCte = "";
  if (includeContent && criteria.content) {
    const query = param(catalogTokens(criteria.content).join(" "));
    const fn = criteria.contentMode === "phrase" ? "phraseto_tsquery" : "plainto_tsquery";
    const document = "to_tsvector('russian'::regconfig, catalog_normalize(s.plain_text))";
    contentCte = `WITH wanted AS (SELECT ${fn}('russian'::regconfig,${query}) AS query),
      content_hits AS (
        SELECT s.book_id, max(ts_rank(${document},w.query)) AS score
        FROM sections s CROSS JOIN wanted w
        WHERE ${document} @@ w.query GROUP BY s.book_id
      ) `;
    contentJoin = " JOIN content_hits h ON h.book_id=b.id";
    scores.push("h.score");
  }
  return {
    values,
    sql: contentCte + `SELECT b.id, ${scores.join(" + ") || "0"} AS rank,
      ${!!criteria.author} AS author_hit, ${!!criteria.tag} AS tag_hit
      FROM books b${contentJoin}${conditions.length ? " WHERE " + conditions.join(" AND ") : ""}`,
  };
}

export function structuredCatalogPage(
  database: Queryable, criteria: CatalogCriteria, sort: CatalogSort, page: number, size: number,
) {
  return readPage(database, structuredSet(criteria), sort, page, size, true);
}

export type CatalogPage = { items: CatalogBook[]; total: number; page: number; size: number };
type PageRow = Omit<CatalogBook, "id"> & {
  id: string | null;
  total: number;
  author_hit: boolean;
  tag_hit: boolean;
};

async function readPage(
  database: Queryable,
  set: { sql: string; values: readonly unknown[] },
  sort: CatalogSort,
  page: number,
  size: number | null,
  searching: boolean,
): Promise<CatalogPage> {
  const offset = (page - 1) * (size ?? 0);
  const limitParam = set.values.length + 1;
  const order = sort === "relevance" ? "rank DESC, title, id" : "title, id";
  // Keep the count even for a page past the end, in the same PostgreSQL snapshot.
  const { rows } = await database.query<PageRow>(
    `WITH found AS MATERIALIZED (${set.sql}), slice AS (
       SELECT b.id, b.title, b.author, b.year, s.rank, s.author_hit, s.tag_hit
       FROM found s JOIN books b ON b.id = s.id
       ORDER BY ${sort === "relevance" ? "s.rank DESC," : ""} b.title, b.id
       LIMIT $${limitParam} OFFSET $${limitParam + 1}
     )
     SELECT slice.*, counts.total FROM (SELECT count(*)::int AS total FROM found) counts
     LEFT JOIN slice ON true ORDER BY ${order}`,
    [...set.values, size, offset],
  );
  const items: CatalogBook[] = [];
  for (const row of rows) {
    if (row.id === null) continue;
    const { id, title, author, year } = row;
    const book: CatalogBook = { id, title, author, year };
    if (searching) {
      book.matchReason = row.author_hit && author ? `Автор: ${author}`
        : row.tag_hit ? "Совпадение по теме" : "Совпадение в сведениях о книге";
    }
    items.push(book);
  }
  return { items, total: rows[0]?.total ?? 0, page, size: size ?? items.length };
}

export function listCatalog(database: Queryable, page: number, size: number) {
  return readPage(database, {
    sql: "SELECT id, 0 AS rank, false AS author_hit, false AS tag_hit FROM books",
    values: [],
  }, "alphabetical", page, size, false);
}

export async function catalogPage(
  database: Queryable,
  query: string,
  sort: CatalogSort,
  page: number,
  size: number | null,
): Promise<CatalogPage> {
  if (!catalogTokens(query).length) return { items: [], total: 0, page, size: size ?? 0 };
  return readPage(database, await lexicalSet(database, query), sort, page, size, true);
}

export async function searchCatalog(
  database: Queryable,
  query: string,
  sort: CatalogSort,
): Promise<CatalogBook[]> {
  return (await catalogPage(database, query, sort, 1, null)).items;
}
