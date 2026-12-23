import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "../auth.js";
import type { PassageHit } from "../contracts/search.js";
import type { CatalogBook, CatalogSet } from "./catalog.js";
import { catalogTokens } from "./split-query.js";
import type { EmbeddingProfile, SearchProfile } from "../embedding/profile.js";
import { isValidBatch } from "../embedding/types.js";
import { textVersion } from "./lexical.js";

export type Kind = "text" | "metadata";
type Status = "pending" | "ready" | "failed" | "unavailable";
type State = { kind: Kind; status: Status; revision: string; profile: string | null; dimensions: number | null; attempts: number };
export type IndexJob = State & { bookId: string; leaseToken: string };
export type Input = { text: string; fingerprint: string; sectionId?: string; start?: number };

export async function schedule(client: PoolClient, bookId: string): Promise<void> {
  await client.query(
    `INSERT INTO book_search_index (book_id,kind) VALUES ($1,'text'),($1,'metadata')
     ON CONFLICT (book_id,kind) DO NOTHING`, [bookId],
  );
}

// A profile change invalidates both kinds, including a previous owner's lease.
// Recovery is explicit so an unavailable model cannot cause a retry loop.
async function reconcile(pool: Pool, profile: EmbeddingProfile, recover: boolean) {
  await pool.query(
    `UPDATE book_search_index SET
       revision=revision+1, status='pending', attempts=0, next_attempt_at=NULL,
       lease_until=NULL, lease_token=NULL,
       embedding=CASE WHEN profile=$1 THEN embedding END,
       fingerprint=CASE WHEN profile=$1 THEN fingerprint END, profile=$1, dimensions=$2
     WHERE (profile IS NOT NULL AND profile<>$1)
        OR ($3 AND status IN ('failed','unavailable'))`,
    [profile.id, profile.ollama.dimensions, recover],
  );
}

export async function resumeIncomplete(pool: Pool, profile: EmbeddingProfile) {
  await reconcile(pool, profile, true);
}

export async function claimNextJob(pool: Pool, kind?: Kind, profile?: EmbeddingProfile): Promise<IndexJob | null> {
  if (profile) await reconcile(pool, profile, false);
  const { rows } = await pool.query<IndexJob>(
    `WITH picked AS (
       SELECT book_id,kind FROM book_search_index
       WHERE status='pending' AND ($1::text IS NULL OR kind=$1)
         AND (next_attempt_at IS NULL OR next_attempt_at<=now())
         AND (lease_until IS NULL OR lease_until<now())
       ORDER BY next_attempt_at NULLS FIRST,book_id,kind FOR UPDATE SKIP LOCKED LIMIT 1
     )
     UPDATE book_search_index j SET lease_token=$2,lease_until=clock_timestamp()+interval '2 minutes',
       fingerprint=CASE WHEN $3::text IS NULL OR j.profile=$3 THEN j.fingerprint END,
       profile=coalesce($3,j.profile),dimensions=coalesce($4,j.dimensions)
     FROM picked p WHERE (j.book_id,j.kind)=(p.book_id,p.kind)
     RETURNING j.book_id AS "bookId",j.kind,j.status,j.revision,j.profile,j.dimensions,j.attempts,j.lease_token AS "leaseToken"`,
    [kind ?? null, randomUUID(), profile?.id ?? null, profile?.ollama.dimensions ?? null],
  );
  return rows[0] ?? null;
}

function identity(job: IndexJob) {
  return [job.bookId, job.kind, job.revision, job.profile, job.leaseToken];
}

const owned = `book_id=$1 AND kind=$2 AND revision=$3 AND profile IS NOT DISTINCT FROM $4
  AND lease_token=$5 AND lease_until>clock_timestamp() AND status='pending'`;

// Model I/O must happen outside this short transaction.
export async function withJob(pool: Pick<Pool, "connect">, job: IndexJob, write: (client: PoolClient) => Promise<boolean>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const book = await client.query("SELECT id FROM books WHERE id=$1 FOR KEY SHARE", [job.bookId]);
    const valid = book.rowCount &&
      (await client.query(`SELECT 1 FROM book_search_index WHERE ${owned} FOR UPDATE`, identity(job))).rowCount;
    const saved = valid && await write(client) &&
      (await client.query(`UPDATE book_search_index SET lease_until=clock_timestamp()+interval '2 minutes'
        WHERE ${owned}`, identity(job))).rowCount;
    await client.query(saved ? "COMMIT" : "ROLLBACK");
    return Boolean(saved);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function saveBatch(pool: Pool, job: IndexJob, inputs: Input[], vectors: readonly (readonly number[])[]) {
  if (!job.profile || !job.dimensions || !isValidBatch(vectors, inputs.length, job.dimensions) ||
      inputs.some(input => textVersion(input.text) !== input.fingerprint)) return false;
  return withJob(pool, job, async client => {
    if (job.kind === "metadata") {
      if (inputs.length !== 1) return false;
      const result = await client.query(
        `UPDATE book_search_index SET embedding=$2::vector
         WHERE book_id=$1 AND kind='metadata' AND fingerprint=$3`,
        [job.bookId, JSON.stringify(vectors[0]), inputs[0].fingerprint],
      );
      return result.rowCount === 1;
    }
    const payload = inputs.map((input, i) => ({ ...input, vector: JSON.stringify(vectors[i]) }));
    const result = await client.query(
      `UPDATE search_fragments f SET embedding=b.vector::vector
       FROM jsonb_to_recordset($2::jsonb) b("sectionId" bigint,start integer,text text,fingerprint text,vector text)
       WHERE f.book_id=$1 AND f.section_id=b."sectionId" AND f.start_offset=b.start
         AND f.fingerprint=b.fingerprint AND f.excerpt=b.text AND f.profile=$3 AND f.dimensions=$4
         AND f.embedding IS NULL`,
      [job.bookId, JSON.stringify(payload), job.profile, job.dimensions],
    );
    return result.rowCount === inputs.length;
  });
}

export async function finishJob(
  pool: Pool, job: IndexJob, status: Status, retry?: "error" | "overloaded",
): Promise<boolean> {
  const attempts = retry === "error" ? job.attempts + 1 : job.attempts;
  const next = retry === "error" && attempts >= 3 ? "failed" : status;
  const delay = retry === "overloaded" ? 1 : retry && next === "pending" ? 2 ** (attempts - 1) : null;
  const result = await pool.query(
    `UPDATE book_search_index j SET status=$6, attempts=$7,
       next_attempt_at=clock_timestamp()+$8::int * interval '1 second',lease_token=NULL,lease_until=NULL
     WHERE ${owned} AND ($6<>'ready' OR (profile IS NOT NULL AND fingerprint IS NOT NULL AND
       CASE WHEN kind='metadata' THEN embedding IS NOT NULL ELSE NOT EXISTS (
         SELECT 1 FROM search_fragments f WHERE f.book_id=j.book_id AND
           (f.embedding IS NULL OR f.profile IS DISTINCT FROM j.profile OR f.dimensions IS DISTINCT FROM j.dimensions)
       ) END))`,
    [...identity(job), next, attempts, delay],
  );
  return result.rowCount === 1;
}

export async function getBookIndexState(pool: Queryable, bookId: string) {
  const { rows } = await pool.query<State & { hasText: boolean }>(
    `SELECT kind,status,revision,profile,dimensions,attempts,
       EXISTS (SELECT 1 FROM sections WHERE book_id=$1 AND plain_text ~ '[^[:space:]]') AS "hasText"
     FROM book_search_index WHERE book_id=$1`, [bookId],
  );
  return { text: rows.find(row => row.kind === "text"), metadata: rows.find(row => row.kind === "metadata"),
    hasText: rows[0]?.hasText ?? false };
}

export type RankedBook = CatalogBook & { distance: number };

// Migration 011 checks dimensions on write. Guard <=> with the stored size
// so the catalog doesn't have to load each out-of-line vector twice.
const eligibleText = `SELECT f.book_id,f.section_id,f.start_offset,f.end_offset,f.embedding,f.dimensions
  FROM search_fragments f JOIN book_search_index j ON j.book_id=f.book_id AND j.kind='text'
  WHERE j.status='ready' AND j.profile=$4 AND j.dimensions=$5 AND f.profile=$4 AND f.dimensions=$5
    AND f.embedding IS NOT NULL`;

// Ranking scores are computed once. Walk thresholds over the retained real candidates,
// never by issuing another embedding request or searching the corpus again.
export function adaptiveMatches<T extends { distance: number; established: boolean }>(
  ranked: T[], initial: number, floor: number, step: number, minimum: number, limit: number,
): T[] {
  const valid = ranked.filter(x => Number.isFinite(x.distance));
  const result = valid.filter(x => x.established).slice(0, limit);
  const target = Math.min(minimum, limit, valid.length);
  if (result.length >= target) return result;
  const rest = valid.filter(x => !x.established).sort((a,b) => a.distance - b.distance);
  // Keep the successful threshold band (up to two short shelves), instead of padding every query to exactly five.
  const bandLimit = Math.min(limit, Math.max(minimum, 10));
  let i = 0;
  let cutoff = Math.min(initial, floor);
  for (;;) {
    while (i < rest.length && result.length < bandLimit && rest[i].distance <= cutoff) result.push(rest[i++]);
    if (result.length >= target) return result;
    if (cutoff >= floor) break;
    cutoff = Math.min(floor, cutoff + step);
  }
  // With very weak evidence the user still wants the nearest real books, not a
  // fabricated hit or an empty shelf. Never cross eligibility/profile boundaries.
  return result.concat(rest.slice(i, i + target - result.length));
}

// Reserve the front of a weak, already selected shelf for corroborated plot evidence.
// Never move a book across the top ten, displace an established match, or change the
// candidate count. The other slots still represent single, potentially decisive scenes.
export function orderPlotFront<T extends { established: boolean; corroborated: number }>(items: T[]): T[] {
  const head = items.slice(0,10);
  const strong = head.filter(x => x.established);
  const weak = head.filter(x => !x.established);
  const front = weak.slice().sort((a,b) => a.corroborated - b.corroborated).slice(0,Math.max(0,3-strong.length));
  const chosen = new Set(front);
  return [...strong,...front,...weak.filter(x => !chosen.has(x)),...items.slice(10)];
}

export async function selectNearestBooks(
  database: Queryable, vector: readonly number[], profile: SearchProfile, limit: number, query: string, scope?: CatalogSet,
) {
  // The lexical and semantic shelves are ranked independently. Metadata filters still constrain eligibility.
  const offset = 9;
  const scopeSql = scope?.sql.replace(/\$(\d+)/g, (_, n) => "$" + (Number(n) + offset));
  const scopeCte = scopeSql ? `scope AS MATERIALIZED (${scopeSql}), ` : "";
  const filter = scope ? " AND EXISTS (SELECT 1 FROM scope WHERE scope.id=f.book_id)" : "";
  const metadata = scope ? "" : `UNION ALL SELECT book_id,NULL,NULL,NULL,embedding,dimensions FROM book_search_index
       WHERE kind='metadata' AND status='ready' AND profile=$4 AND dimensions=$5
         AND embedding IS NOT NULL`;
  const { maxDistance, singleDistance, minChars } = profile.catalog ??
    { maxDistance:profile.maxDistance, singleDistance:profile.maxDistance, minChars:0 };
  const maxBooks = Math.min(limit, profile.candidates);
  if (maxBooks <= 0) return [];
  const fallback = profile.catalogFallback ?? { minimum: 5, floorDistance: 0.6, step: 0.05 };
  const words = catalogTokens(query);
  // A clue describing a story should be supported by more than one accidental line.
  // Treat distant parts of a long single-section edition like separate chapters.
  // An excerpt crossing a 12,000-character boundary is eligible as the nearest
  // passage, but never corroboration on both sides of that boundary.
  // A short story may have a single decisive scene: only blend in corroborating
  // evidence as the covered text grows. A strong synopsis remains independently eligible; lookup-by-name keeps
  // its calibrated nearest-passage behavior. Only compact scalar distances are aggregated.
  const signals = !profile.catalog || words.length < 3 ? `per_book AS (
       SELECT book_id,min(d) AS nearest,min(d) AS distance,min(d) AS corroborated,
         count(section_id) FILTER (WHERE d<=$2) AS support
       FROM distances WHERE d<'Infinity'::float8 GROUP BY book_id
     )` : `section_best AS (
       SELECT book_id,section_id,start_offset/12000 AS block,min(d) AS d,
         LEAST(max(end_offset),(start_offset/12000+1)::bigint*12000)-min(start_offset) AS covered,
         min(d) FILTER (WHERE start_offset/12000=(end_offset-1)/12000) AS evidence_d,
         count(section_id) FILTER (WHERE d<=$2) AS support
       FROM distances WHERE d<'Infinity'::float8 GROUP BY book_id,section_id,start_offset/12000
     ), signals AS (
       SELECT book_id,min(d) AS nearest,sum(covered) AS covered,min(d) FILTER (WHERE section_id IS NULL) AS metadata,
         min(d) FILTER (WHERE section_id IS NOT NULL) AS best_text,
         (array_agg(evidence_d ORDER BY evidence_d) FILTER (WHERE evidence_d IS NOT NULL))[1:5] AS text_hits,
         sum(support) AS support
       FROM section_best GROUP BY book_id
     ), parts AS (
       SELECT *,COALESCE((SELECT avg(v) FROM unnest(text_hits) AS v) - best_text,0)
         * GREATEST(cardinality(text_hits)-1,0) * 0.15 AS penalty
       FROM signals
     ), per_book AS (
       SELECT book_id,nearest,support,
         LEAST(metadata,best_text+penalty) AS corroborated,
         LEAST(metadata,best_text+penalty*GREATEST(0,LEAST(1,(covered-60000)/60000.0))) AS distance
       FROM parts
     )`;
  type Score = RankedBook & { established: boolean; corroborated: number };
  const { rows } = await database.query<Score>(
    `WITH ${scopeCte}eligible AS (
       ${eligibleText} AND f.end_offset - f.start_offset >= $7${filter}
       ${metadata}
     ), distances AS MATERIALIZED (
       SELECT e.book_id,e.section_id,e.start_offset,e.end_offset,
         CASE WHEN e.dimensions=$5 THEN e.embedding <=> $1::vector END AS d FROM eligible e
     ), ${signals}, evidence AS (
       SELECT *,bool_or(distance<=$8) OVER () AS any_strong FROM per_book
     ), rawbest AS MATERIALIZED (
       SELECT book_id,nearest,distance,corroborated,(distance<=$2 AND (distance<=$8 OR
         (support>=3 AND (cardinality($6::text[])>3 OR any_strong)))) AS established
       FROM evidence ORDER BY established DESC,distance,book_id LIMIT $3
     ), best AS MATERIALIZED (
       SELECT * FROM rawbest WHERE established
       UNION ALL (SELECT * FROM rawbest WHERE NOT established ORDER BY distance,book_id LIMIT $9)
     ), passages AS (
       SELECT DISTINCT ON (d.book_id) d.book_id,d.section_id,d.start_offset,d.end_offset,d.d
       FROM distances d JOIN best ON best.book_id=d.book_id
       WHERE d.section_id IS NOT NULL AND d.d<'Infinity'::float8 AND
         (d.d<=$2 OR (NOT best.established AND d.d=best.nearest))
       ORDER BY d.book_id,d.d,d.section_id,d.start_offset
     )
     SELECT b.id,b.title,b.author,b.year,best.distance,best.established,best.corroborated,
       CASE WHEN s.id IS NOT NULL THEN json_build_object(
         'position',json_build_object('sectionId',s.id::text,'offset',p.start_offset),
         'endOffset',p.end_offset,'version',encode(sha256(convert_to(s.plain_text,'UTF8')),'hex')) END AS passage
     FROM best JOIN books b ON b.id=best.book_id
     LEFT JOIN passages p ON p.book_id=b.id LEFT JOIN sections s ON s.id=p.section_id AND s.book_id=b.id
     ORDER BY best.established DESC,${scope ? "best.distance" : `best.distance - CASE WHEN best.established AND EXISTS (
       SELECT 1 FROM catalog_terms WHERE book_id=b.id AND field='author' AND token=ANY($6::text[])
     ) THEN 0.015 ELSE 0 END`},b.id`,
    [JSON.stringify(vector), maxDistance, maxBooks, profile.id, profile.dimensions,
      words, minChars, singleDistance, Math.max(10, fallback.minimum), ...(scope?.values ?? [])],
  );
  const selected = adaptiveMatches(rows, singleDistance, Math.max(singleDistance, fallback.floorDistance), fallback.step,
    fallback.minimum, maxBooks);
  const ordered = profile.catalog && words.length >= 3 ? orderPlotFront(selected) : selected;
  return ordered.map(({ established, corroborated, passage, ...book }) =>
      passage ? { ...book, passage } : book) as RankedBook[];
}

export function distinctPassages<T extends PassageHit>(ranked: T[]): T[] {
  const retained: T[] = [];
  for (const hit of ranked) {
    const start = hit.position.offset;
    if (retained.some(other => {
      if (hit.bookId !== other.bookId || hit.version !== other.version ||
          hit.position.sectionId !== other.position.sectionId) return false;
      const left = other.position.offset;
      const overlap = Math.min(hit.endOffset, other.endOffset) - Math.max(start, left);
      return 2 * overlap >= Math.min(hit.endOffset - start, other.endOffset - left);
    })) continue;
    retained.push(hit);
  }
  return retained;
}

export async function selectNearest(
  database: Queryable, bookId: string, vector: readonly number[], profile: SearchProfile, limit: number, includeAdditional = false,
) {
  const { rows } = await database.query<PassageHit & { distance: number; established: boolean }>(
    `WITH eligible AS MATERIALIZED (${eligibleText} AND f.book_id=$6 AND vector_dims(f.embedding)=$5),
     best AS MATERIALIZED (
       SELECT e.book_id,e.section_id,e.start_offset,e.end_offset,e.embedding <=> $1::vector AS distance
       FROM eligible e ORDER BY distance,e.section_id,e.start_offset LIMIT $3
     )
     SELECT s.book_id AS "bookId", coalesce(s.title,'Раздел '||s.ordinal) AS chapter,
       json_build_object('sectionId',s.id::text,'offset',b.start_offset) AS position,
       b.end_offset AS "endOffset", encode(sha256(convert_to(s.plain_text,'UTF8')),'hex') AS version,
       left(f.excerpt,210) AS snippet,'semantic' AS match,b.distance,b.distance <= $2 AS established
     FROM best b JOIN sections s ON s.id=b.section_id
     JOIN search_fragments f ON (f.book_id,f.section_id,f.start_offset)=(b.book_id,b.section_id,b.start_offset)
     ORDER BY b.distance,s.ordinal,b.start_offset`,
    [JSON.stringify(vector), profile.maxDistance, profile.candidates, profile.id, profile.dimensions, bookId],
  );
  // Dedupe before filling the requested shelf, so overlapping evidence is counted once.
  // Relax in memory, and never search other books or request a second embedding.
  const ranked = distinctPassages(rows.filter(row => Number.isFinite(row.distance)));
  const selected = adaptiveMatches(ranked, profile.maxDistance, Math.max(profile.maxDistance, 0.6),
    0.05, 5, Math.min(limit, profile.candidates, 10));
  const first = new Set(selected);
  return (includeAdditional ? ranked.slice(0, limit) : selected).map(row => {
    const { distance, established, ...hit } = row;
    return { ...hit, additional: !first.has(row) };
  });
}
