import type { Pool, PoolClient } from "pg";
import { schedule, type IndexJob, withJob } from "./search-index.js";
import { textVersion } from "./lexical.js";
import { chunkSection, estimatedBudget, type ChunkBudget } from "./chunks.js";

export async function indexBook(
  database: Pick<Pool, "connect">,
  bookId: string,
  budget: ChunkBudget = estimatedBudget,
  job?: IndexJob,
): Promise<number> {
  if (job) {
    if (job.kind !== "text" || job.bookId !== bookId) return 0;
    let count = 0;
    const saved = await withJob(database, job, async client => {
      count = await prepare(client, bookId, budget);
      return true;
    });
    return saved ? count : 0;
  }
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

    await schedule(client, bookId);
    const count = await prepare(client, bookId, budget);
    await client.query("COMMIT");
    return count;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function prepare(client: PoolClient, bookId: string, budget: ChunkBudget) {
  const { rows: [state] } = await client.query(
    "SELECT revision,profile,dimensions,fingerprint FROM book_search_index WHERE book_id=$1 AND kind='text' FOR UPDATE",
    [bookId],
  );
  const sections = await client.query<{ id: string; plain_text: string }>(
    "SELECT id, plain_text FROM sections WHERE book_id = $1 ORDER BY ordinal",
    [bookId],
  );
  const digest = textVersion(JSON.stringify([budget.target, budget.max, budget.overlap, sections.rows]));
  if (state.fingerprint === digest) {
    const result = await client.query("SELECT count(*) FROM search_fragments WHERE book_id=$1", [bookId]);
    return Number(result.rows[0].count);
  }
  const fragments = sections.rows.flatMap(section =>
    chunkSection(section.plain_text, budget).map(chunk => ({
      section_id: section.id,
      start_offset: chunk.startOffset,
      end_offset: chunk.endOffset,
      excerpt: chunk.text,
      fingerprint: textVersion(chunk.text),
    })),
  );
  // Read the old vectors in the same statement snapshot, before addresses move.
  await client.query(
    `WITH next AS MATERIALIZED (
       SELECT * FROM jsonb_to_recordset($2::jsonb) AS f(
         section_id bigint, start_offset integer, end_offset integer, excerpt text, fingerprint text
       )
     ), reusable AS MATERIALIZED (
       SELECT DISTINCT ON (fingerprint,excerpt) fingerprint,excerpt,embedding
       FROM search_fragments WHERE book_id=$1 AND profile=$3 AND dimensions=$4 AND embedding IS NOT NULL
     ), removed AS (
       DELETE FROM search_fragments f WHERE book_id=$1 AND NOT EXISTS (
         SELECT 1 FROM next n WHERE (f.section_id,f.start_offset)=(n.section_id,n.start_offset)
       )
     )
     INSERT INTO search_fragments AS f
       (book_id,section_id,start_offset,end_offset,excerpt,fingerprint,profile,dimensions,embedding)
     SELECT $1,n.section_id,n.start_offset,n.end_offset,n.excerpt,n.fingerprint,$3,$4,r.embedding
     FROM next n LEFT JOIN reusable r USING (fingerprint,excerpt)
     ON CONFLICT (book_id,section_id,start_offset) DO UPDATE SET
       end_offset=excluded.end_offset, excerpt=excluded.excerpt, fingerprint=excluded.fingerprint,
       profile=excluded.profile, dimensions=excluded.dimensions, embedding=excluded.embedding
     WHERE (f.end_offset,f.excerpt,f.fingerprint,f.profile,f.dimensions)
       IS DISTINCT FROM (excluded.end_offset,excluded.excerpt,excluded.fingerprint,excluded.profile,excluded.dimensions)`,
    [bookId, JSON.stringify(fragments), state.profile, state.dimensions],
  );
  const updated = await client.query(
    `UPDATE book_search_index SET fingerprint=$3,status='pending'
     WHERE book_id=$1 AND kind='text' AND revision=$2`,
    [bookId, state.revision, digest],
  );
  if (!updated.rowCount) throw new Error("Index revision changed during preparation");
  return fragments.length;
}
