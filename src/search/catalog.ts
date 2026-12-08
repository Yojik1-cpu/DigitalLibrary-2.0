import type { Queryable } from "../auth.js";
import { splitCatalogQuery, type CatalogVocabulary } from "./split-query.js";

export type CatalogSort = "alphabetical" | "popularity";

export type CatalogBook = {
  id: string;
  title: string;
  author: string | null;
  year: number | null;
  matchReason?: string;
};

const orderBy: Record<CatalogSort, string> = {
  alphabetical: "title ASC, id ASC",
  popularity: "open_count DESC, title ASC, id ASC",
};

export async function listCatalog(
  database: Queryable,
  sort: CatalogSort,
): Promise<CatalogBook[]> {
  const books = await database.query<CatalogBook>(
    `SELECT id, title, author, year FROM books ORDER BY ${orderBy[sort]}`,
  );
  return books.rows;
}

export async function searchCatalog(
  database: Queryable,
  query: string,
  sort: CatalogSort,
): Promise<CatalogBook[]> {
  if (!query.trim()) {
    return [];
  }

  const { rows: [vocabulary] } = await database.query<CatalogVocabulary>(
    `SELECT
       ARRAY(SELECT DISTINCT title FROM books) AS title,
       ARRAY(SELECT DISTINCT author FROM books WHERE author IS NOT NULL) AS author,
       ARRAY(SELECT DISTINCT tag FROM books CROSS JOIN LATERAL unnest(tags) AS known(tag)) AS tag`,
  );
  const { filters, meaning } = splitCatalogQuery(query, vocabulary);
  if (!meaning && Object.keys(filters).length === 0) {
    return [];
  }

  const { rows: books } = await database.query<CatalogBook & { tags: string[] }>(
    `SELECT id, title, author, year, tags FROM books
     WHERE ($1::text[] IS NULL OR title = ANY($1))
       AND ($2::text[] IS NULL OR author = ANY($2))
       AND ($3::text[] IS NULL OR tags && $3)
       AND ($4::text = '' OR
         to_tsvector('simple', concat_ws(' ', title, author, year::text, description,
                                        array_to_string(tags, ' ')))
         @@ plainto_tsquery('simple', $4))
     ORDER BY ${orderBy[sort]}`,
    [filters.title ?? null, filters.author ?? null, filters.tag ?? null, meaning],
  );

  return books.map(({ tags, ...book }) => {
    const reasons: string[] = [];
    if (filters.title) reasons.push(`Название: ${book.title}`);
    if (filters.author) reasons.push(`Автор: ${book.author}`);
    if (filters.tag) {
      const matchingTags = tags.filter((tag) => filters.tag?.includes(tag));
      reasons.push(`Тема: ${matchingTags.join(", ")}`);
    }
    if (meaning) reasons.push("Совпадение в сведениях о книге");
    return { ...book, matchReason: reasons.join(" · ") };
  });
}
