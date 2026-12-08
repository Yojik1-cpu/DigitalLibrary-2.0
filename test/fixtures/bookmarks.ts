import type { Queryable } from "../../src/auth.js";

export async function insertLocalBookmark(database: Queryable, readerId: string, bookId: string) {
  const { rows } = await database.query<{ id: string }>(
    `WITH section AS (
       INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
       VALUES ($2, 1, 'Text', '<p>Text</p>') RETURNING id
     ), bookmark AS (
       INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset)
       SELECT $1, $2, id, 0 FROM section RETURNING id
     )
     INSERT INTO bookmark_placements (bookmark_id, book_id)
     SELECT id, $2 FROM bookmark RETURNING bookmark_id AS id`,
    [readerId, bookId],
  );
  return rows[0];
}
