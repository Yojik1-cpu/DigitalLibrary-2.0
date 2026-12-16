import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { indexBook } from "../search/index-book.js";
import { textVersion } from "../search/lexical.js";
import { metadataInput } from "../search/metadata-input.js";
import {
  claimNextJob, finishJob, resumeIncomplete, saveBatch, withJob, type IndexJob, type Input, type Kind,
} from "../search/search-index.js";
import type { EmbeddingProfile } from "./profile.js";
import type { EmbeddingQueue } from "./queue.js";

type BatchQueue = Pick<EmbeddingQueue, "embedBatch">;

async function metadata(pool: Pool, job: IndexJob, profile: EmbeddingProfile, max: number) {
  const inputs: Input[] = [];
  const valid = await withJob(pool, job, async client => {
    const { rows: [book] } = await client.query(
      "SELECT title,author,tags,description FROM books WHERE id=$1", [job.bookId],
    );
    const text = metadataInput(book, { ...profile.budget, max });
    const fingerprint = textVersion(text);
    const changed = await client.query(
      `UPDATE book_search_index SET fingerprint=$2,embedding=NULL
       WHERE book_id=$1 AND kind='metadata' AND (fingerprint IS DISTINCT FROM $2 OR embedding IS NULL)`,
      [job.bookId, fingerprint],
    );
    if (changed.rowCount) inputs.push({ text, fingerprint });
    return true;
  });
  return valid ? inputs : [];
}

async function missing(pool: Pool, job: IndexJob, size: number) {
  const { rows } = await pool.query<Input>(
    `SELECT f.section_id AS "sectionId",f.start_offset AS start,f.excerpt AS text,f.fingerprint
     FROM search_fragments f JOIN book_search_index j ON j.book_id=f.book_id AND j.kind='text'
     WHERE f.book_id=$1 AND j.lease_token=$2 AND j.lease_until>clock_timestamp()
       AND f.profile=j.profile AND f.embedding IS NULL
     ORDER BY f.section_id,f.start_offset LIMIT $3`, [job.bookId, job.leaseToken, size],
  );
  return rows;
}

// Persist the smaller ranges so a restart never recreates the oversized input.
async function splitInput(pool: Pool, job: IndexJob, input: Input) {
  const { text, start, sectionId } = input;
  if (start === undefined || !sectionId) return false;
  const cuts = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), s => s.index);
  if (cuts.length < 2) throw new Error("Embedding context cannot fit one grapheme");
  return withJob(pool, job, async client => {
    const { rows } = await client.query(
      `SELECT start_offset FROM search_fragments WHERE book_id=$1 AND section_id=$2
       AND start_offset>$3 AND start_offset<$4`, [job.bookId, sectionId, start, start + text.length],
    );
    const occupied = new Set(rows.map(r => r.start_offset));
    const middle = Math.floor(cuts.length / 2);
    const cut = cuts.slice(1).filter(i => !occupied.has(start + i) && text.slice(0, i).trim() && text.slice(i).trim())
      .sort((a,b) => Math.abs(a - cuts[middle]) - Math.abs(b - cuts[middle]))[0];
    if (!cut) throw new Error("No safe split for embedding input");
    const result = await client.query(
      `DELETE FROM search_fragments WHERE book_id=$1 AND section_id=$2 AND start_offset=$3
       AND fingerprint=$4 AND excerpt=$5 AND embedding IS NULL`,
      [job.bookId, sectionId, start, input.fingerprint, text],
    );
    if (!result.rowCount) return false;
    for (const [offset, part] of [[start, text.slice(0, cut)], [start + cut, text.slice(cut)]] as const) {
      await client.query(
        `INSERT INTO search_fragments (book_id,section_id,start_offset,end_offset,excerpt,fingerprint,profile,dimensions)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [job.bookId, sectionId, offset, offset + part.length, part, textVersion(part), job.profile, job.dimensions],
      );
    }
    return true;
  });
}

export async function runNext(
  pool: Pool, queue: BatchQueue, profile: EmbeddingProfile | null, kind?: Kind, signal?: AbortSignal,
): Promise<boolean> {
  const job = await claimNextJob(pool, kind, profile ?? undefined);
  if (!job) return false;
  if (!profile) {
    await finishJob(pool, job, "unavailable");
    return true;
  }
  try {
    let size = profile.batchSize;
    let max = profile.budget.max;
    if (job.kind === "text") await indexBook(pool, job.bookId, profile.budget, job);
    while (!signal?.aborted) {
      const inputs = job.kind === "text" ? await missing(pool, job, size) : await metadata(pool, job, profile, max);
      if (!inputs.length) {
        await finishJob(pool, job, "ready");
        return true;
      }
      const result = await queue.embedBatch(inputs.map(input => input.text));
      if (result.status === "context-exceeded") {
        if (inputs.length > 1) size = 1;
        else if (job.kind === "metadata") max = profile.budget.count(inputs[0].text) - 1;
        else if (!await splitInput(pool, job, inputs[0])) return true;
        continue;
      }
      if (result.status === "closed") break;
      if (result.status !== "ready") {
        if (result.status === "unavailable") await finishJob(pool, job, "unavailable");
        else await finishJob(pool, job, "pending", result.status === "overloaded" ? "overloaded" : "error");
        return true;
      }
      if (!await saveBatch(pool, job, inputs, result.vectors)) return true;
      if (job.kind === "metadata") {
        await finishJob(pool, job, "ready");
        return true;
      }
    }
    await finishJob(pool, job, "pending");
  } catch (error) {
    await finishJob(pool, job, "pending", "error");
    throw error;
  }
  return true;
}

export async function dispatchJobs(
  pool: Pool, queue: BatchQueue, profile: EmbeddingProfile | null, signal: AbortSignal,
  onError: (cause: unknown) => void,
) {
  let startup = true;
  while (!signal.aborted) {
    try {
      if (startup && profile) await resumeIncomplete(pool, profile);
      startup = false;
      if (await runNext(pool, queue, profile, undefined, signal)) continue;
    } catch (error) {
      onError(error);
    }
    await delay(1000, undefined, { signal }).catch(() => {});
  }
}
