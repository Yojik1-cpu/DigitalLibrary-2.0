import type { Pool } from "pg";
import { chunkSection } from "./chunks.js";

export async function indexBook(
  database: Pick<Pool, "connect">,
  bookId: string,
): Promise<number> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const book = await client.query(
      "SELECT id FROM books WHERE id = $1 FOR UPDATE",
      [bookId],
    );
    if (book.rowCount === 0) {
      await client.query("COMMIT");
      return 0;
    }

    const sections = await client.query<{ id: string; plain_text: string }>(
      "SELECT id, plain_text FROM sections WHERE book_id = $1 ORDER BY ordinal",
      [bookId],
    );
    const fragments = sections.rows.flatMap((section) =>
      chunkSection(section.plain_text).map((chunk) => ({
        section_id: section.id,
        start_offset: chunk.startOffset,
        end_offset: chunk.endOffset,
        excerpt: chunk.text,
      })),
    );
    const payload = JSON.stringify(fragments);
    const removed = await client.query(
      `DELETE FROM search_fragments AS previous
       WHERE previous.book_id = $1 AND NOT EXISTS (
         SELECT 1
         FROM jsonb_to_recordset($2::jsonb) AS next(section_id bigint, start_offset integer)
         WHERE (previous.section_id, previous.start_offset) = (next.section_id, next.start_offset)
       )`,
      [bookId, payload],
    );
    const written = await client.query(
      `INSERT INTO search_fragments (book_id, section_id, start_offset, end_offset, excerpt)
       SELECT $1, section_id, start_offset, end_offset, excerpt
       FROM jsonb_to_recordset($2::jsonb) AS next(
         section_id bigint, start_offset integer, end_offset integer, excerpt text
       )
       ON CONFLICT (book_id, section_id, start_offset) DO UPDATE
       SET end_offset = EXCLUDED.end_offset, excerpt = EXCLUDED.excerpt, embedding = NULL
       WHERE (search_fragments.end_offset, search_fragments.excerpt)
         IS DISTINCT FROM (EXCLUDED.end_offset, EXCLUDED.excerpt)`,
      [bookId, payload],
    );
    await client.query(
      `INSERT INTO book_search_index (book_id) VALUES ($1)
       ON CONFLICT (book_id) DO UPDATE SET status = 'pending' WHERE $2`,
      [bookId, Boolean(removed.rowCount || written.rowCount)],
    );
    await client.query("COMMIT");
    return fragments.length;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
