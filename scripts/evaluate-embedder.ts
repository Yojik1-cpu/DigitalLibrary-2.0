import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createDemoAccounts, createSessionToken } from "../src/auth.js";
import { insertBook } from "../src/books/store.js";
import { runNext } from "../src/embedding/index-jobs.js";
import { readProfile } from "../src/embedding/profile.js";
import { EmbeddingQueue } from "../src/embedding/queue.js";
import { selectNearestBooks } from "../src/search/search-index.js";
import { escapeHtml } from "../src/views.js";
import { createTestDatabase } from "../test/database.js";

type Options = { mode: "fake" | "ollama"; cases: string; runs: number; serve?: boolean; counter?: string; load?: number };
type Section = { id: string; title: string; topic?: string; text: string };
type Book = { id: string; title: string; author: string; description?: string; topic?: string; sections: Section[] };
type Place = { book: string; section: string; anchor: string };
type Example = { id: string; query: string; topic?: string; expected: string[]; place?: Place };
type Corpus = { books: Book[]; cases: Example[] };

export function percentile(ms: number[], p: number) {
  if (!ms.length || !(p > 0 && p <= 1)) throw new Error("Invalid sample");
  return [...ms].sort((a,b) => a-b)[Math.ceil(ms.length*p)-1];
}

export function scoreCase(expected: string[], actual: string[]) {
  const ids = [...new Set(actual)];
  const hit = (n: number) => Number(ids.slice(0,n).some(id => expected.includes(id)));
  return { hit1: hit(1), hit5: hit(5), falsePositive: Number(!expected.length && ids.length > 0) };
}

export function recallAt(expected: string[], actual: string[], k: number) {
  const relevant = new Set(expected);
  if (!relevant.size) return null;
  const found = new Set(actual.slice(0,k).filter(id => relevant.has(id)));
  return found.size / relevant.size;
}

function validate(data: Corpus) {
  const unique = (rows: {id: string}[]) => rows.length && rows.every(row => row.id) &&
    new Set(rows.map(row => row.id)).size === rows.length;
  if (!unique(data.books) || !unique(data.cases)) throw new Error("Missing or repeated IDs");
  for (const book of data.books) {
    if (!book.title || !unique(book.sections) || book.sections.some(s => !s.text.trim())) throw new Error(book.id);
  }
  return data.cases.map(item => {
    if (!item.query.trim() || !item.expected.every(id => data.books.some(book => book.id === id))) throw new Error(item.id);
    const p = item.place;
    if (!p) return { ...item, place: undefined };
    const text = data.books.find(b => b.id === p.book)?.sections.find(s => s.id === p.section)?.text;
    if (!text || !p.anchor || text.indexOf(p.anchor) < 0 || text.indexOf(p.anchor) !== text.lastIndexOf(p.anchor)) {
      throw new Error("Missing or ambiguous anchor in " + item.id);
    }
    return { ...item, place: { ...p, offset: text.indexOf(p.anchor) } };
  });
}

// Labels exercise the HTTP protocol and ranking pipeline. They are never used in Ollama mode.
async function simulator(data: Corpus) {
  const labels = new Map<string,string>();
  for (const b of data.books) {
    labels.set(b.title, b.topic ?? b.id);
    for (const s of b.sections) labels.set(s.text, s.topic ?? b.id);
  }
  for (const example of data.cases) labels.set(example.query, example.topic ?? example.expected[0] ?? "unknown");
  const axes = [...new Set([...labels.values(), "unknown"])];
  function vector(input: string) {
    const topic = labels.get(input) ?? labels.get(input.split("\n")[0]) ?? "unknown";
    return axes.map(axis => Number(axis === topic));
  }
  const server = createServer(async (req,res) => {
    if (req.url !== "/api/embed" || req.method !== "POST") return void res.writeHead(404).end();
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const { input, model, truncate } = JSON.parse(Buffer.concat(chunks).toString());
      if (model !== "fixture" || truncate !== false) throw new Error();
      const embeddings = (Array.isArray(input) ? input : [input]).map(vector);
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({ model, embeddings }));
    } catch { res.writeHead(400).end(); }
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  return {
    env: { OLLAMA_URL: "http://127.0.0.1:" + address.port, OLLAMA_MODEL: "fixture",
      EMBED_MODEL_REVISION: "labels-v1", EMBED_DIMENSIONS: String(axes.length),
      SEARCH_MAX_DISTANCE: "0.25", SEARCH_CANDIDATES: "128" },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function monitor(queue: EmbeddingQueue) {
  const stats = { completedBatches: 0, calls: 0, errors: [] as string[],
    waitMs: [] as number[], events: [] as { type: string; ms: number; status: string }[] };
  const embed = queue.embed.bind(queue);
  const batch = queue.embedBatch.bind(queue);
  let vector: readonly number[] = [];
  let previousEnd = 0;
  // With one worker the previous completed job bounds the wait behind other inputs.
  function record(type: string, start: number, status: string) {
    const end = performance.now();
    if (status !== "ready") stats.errors.push(status);
    if (type === "query") stats.waitMs.push(Math.max(0, previousEnd - start));
    stats.events.push({ type, ms: end - start, status });
    previousEnd = end;
  }
  queue.embed = async text => {
    stats.calls++;
    const start = performance.now();
    const result = await embed(text);
    record("query",start,result.status);
    if (result.status === "ready") vector = result.vector;
    return result;
  };
  queue.embedBatch = async texts => {
    const start = performance.now();
    const result = await batch(texts);
    record("batch",start,result.status);
    if (result.status === "ready") stats.completedBatches++;
    return result;
  };
  return { stats, lastVector: () => vector };
}

function distribution(ms: number[]) {
  return ms.length ? { p50: percentile(ms,.5), p95: percentile(ms,.95), samples: ms.length } : null;
}

export async function evaluate(options: Options) {
  if (!["fake","ollama"].includes(options.mode) || !Number.isSafeInteger(options.runs) || options.runs < 1 ||
      (options.load !== undefined && options.load !== 50) || (options.load && options.serve)) throw new Error("Invalid options");
  const bytes = await readFile(options.cases);
  const corpusSha256 = createHash("sha256").update(bytes).digest("hex");
  const data: Corpus = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  const examples = validate(data);
  const fake = options.mode === "fake" ? await simulator(data) : null;
  let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
  let app: ReturnType<typeof buildApp> | undefined;
  try {
    const env: NodeJS.ProcessEnv = { ...(fake?.env ?? process.env) };
    if (options.counter) env.EMBED_COUNTER_MODULE = options.counter;
    const profile = await readProfile(env);
    if (!profile) throw new Error("Ollama profile required");
    database = await createTestDatabase();
    const { pool } = database;
    await migrate(pool);
    const password = randomUUID();
    const sessionSecret = randomUUID();
    await createDemoAccounts(pool, ["reader","reader2","librarian"].map(login =>
      ({ login, password, role: login === "librarian" ? "librarian" : "reader" })));
    const queue = new EmbeddingQueue({ ollama: profile.ollama, maxInteractive: profile.maxInteractive,
      batchTimeoutMs: profile.ollama.timeoutMs + 5000 });
    const { stats, lastVector } = monitor(queue);
    app = buildApp({ database: pool, sessionSecret, embeddingQueue: queue, searchProfile: profile });
    const headers = { cookie: "dl_session=" + createSessionToken("1",sessionSecret) };
    const ids = new Map<string,string>();
    const sections = new Map<string,string>();
    const books = [...data.books];
    for (let i=0; i<(options.load ?? 0); i++) {
      books.push({ ...data.books[0], id:"load-"+i, title:"Нагрузочная книга "+i });
    }
    for (const book of books) {
      const stored = await insertBook(pool, { title: book.title, author: book.author, year:null, tags:[],
        description: book.description ?? null, images:[], toc: book.sections.map((s,i) =>
          ({ ordinal:i+1, sectionOrdinal:i+1, title:s.title || s.id, anchor:null })),
        sections: book.sections.map((s,i) => ({ ordinal:i+1,title:s.title || s.id,plainText:s.text,
          safeHtml:"<p>"+escapeHtml(s.text)+"</p>" })) });
      ids.set(stored.id,book.id);
      for (const s of stored.sections) sections.set(s.id,book.sections[s.ordinal-1].id);
    }

    const started = performance.now();
    const indexAll = async () => {
      while (await runNext(pool, queue, profile)) {
        if (stats.errors.some(error => error !== "context-exceeded")) throw new Error("Indexing failed: "+stats.errors.at(-1));
      }
    };
    if (options.load) {
      const indexing = indexAll();
      const readers = async () => {
        for (let n=0; n<20; n++) {
          const answers = await Promise.all(examples.slice(0,10).map(item => queue.embed(item.query)));
          if (answers.some(answer => answer.status !== "ready")) throw new Error("Load query failed");
        }
      };
      const outcomes = await Promise.allSettled([indexing,readers()]);
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    } else await indexAll();
    const elapsedMs = performance.now()-started;
    const { rows:[index] } = await pool.query(`SELECT count(*)::int AS fragments,
      (pg_total_relation_size('search_fragments') + pg_total_relation_size('book_search_index'))::float8 AS bytes,
      (SELECT count(*)::int FROM book_search_index WHERE status='ready') AS ready FROM search_fragments`);
    if (index.ready !== 2*books.length) throw new Error("Incomplete index");
    if (options.serve) {
      const url = await app.listen({host:"127.0.0.1",port:0});
      console.log("mode="+options.mode, url, "reader / reader2 / librarian", password);
      await new Promise<void>(resolve => {
        const stop = () => {
          process.off("SIGTERM",stop);
          process.off("SIGINT",stop);
          resolve();
        };
        process.on("SIGINT",stop);
        process.on("SIGTERM",stop);
      });
    }

    const server = app;
    async function request(url: string) {
      const start = performance.now();
      const response = await server.inject({ headers, url });
      const ms = performance.now()-start;
      const body = response.json();
      if (response.statusCode !== 200 || !["found","not_found"].includes(body.status)) {
        throw new Error("Search failed: "+ (body.reason ?? response.statusCode));
      }
      return { ...body, ms } as { revision:string; resultId?:string; items:{id:string}[]; total:number; ms:number };
    }
    const cases: Array<ReturnType<typeof scoreCase> & {
      id: string; run: number; expected: string[]; actual: string[]; fastIds: string[]; overlap: string[];
      recall3: number | null; recall5: number | null;
      place?: Place & {offset:number}; placeHit?: boolean; calls: number; fastMs: number; semanticMs: number;
      positions: { book: string; section: string; offset: number; endOffset: number }[];
    }> = [];
    if (!options.load && !options.serve) {
      for (let run=1; run<=options.runs; run++) {
        for (const { id,query,expected,place } of examples) {
          const calls = stats.calls;
          const base = "/api/search/catalog?size=96&q="+encodeURIComponent(query);
          const fast = await request(base);
          const slow = await request(base+"&branch=semantic&revision="+fast.revision);
          if (stats.calls !== calls+1) throw new Error("Unexpected embedding count");
          const all = await selectNearestBooks(pool,lastVector(),profile,profile.candidates,query);
          const fastIds = fast.items.map(b => ids.get(b.id)!);
          const actual = [...fastIds, ...slow.items.map(b => ids.get(b.id)!)];
          const overlap = all.map(b => ids.get(b.id)!).filter(key => fastIds.includes(key));
          const positions = all.flatMap(b => b.passage ? [{ book:ids.get(b.id)!, section:sections.get(b.passage.position.sectionId)!,
            offset:b.passage.position.offset, endOffset:b.passage.endOffset }] : []);
          const placeHit = place && positions.some(p => p.book === place.book && p.section === place.section &&
            p.offset <= place.offset && place.offset < p.endOffset);
          cases.push({ id,run,expected,actual,place,positions,placeHit,overlap,fastIds,calls:stats.calls-calls,
            recall3:recallAt(expected,actual,3), recall5:recallAt(expected,actual,5),
            ...scoreCase(expected,actual), fastMs:fast.ms, semanticMs:slow.ms });
        }
      }
    }
    const summary = (cold: boolean) => {
      const rows = cases.filter(row => (row.run === 1) === cold);
      return { fast:distribution(rows.map(row => row.fastMs)), semantic:distribution(rows.map(row => row.semanticMs)) };
    };
    const { count, ...chunks } = profile.budget;
    return {
      mode:options.mode, profile:{ model:profile.ollama.model, revision:profile.revision, dimensions:profile.dimensions,
        chunks, maxDistance:profile.maxDistance, catalog:profile.catalog, candidates:profile.candidates, batchSize:profile.batchSize,
        maxInteractive:profile.maxInteractive }, corpusSha256, tokenBudgetVerified:profile.counterMode === "module",
      runs:options.load || options.serve ? 0 : options.runs, load:options.load, cases,
      timings:{ first:summary(true), warm:summary(false) }, index:{...index,elapsedMs}, queue:stats,
    };
  } finally {
    try { await app?.close(); }
    finally {
      try { await fake?.close(); } finally { await database?.close(); }
    }
  }
}

async function main(args: string[]) {
  const values = new Map<string,string>();
  for (const arg of args) {
    const match = /^--(mode|cases|runs|out|counter|load)=(.+)$/.exec(arg);
    const key = match?.[1] ?? (arg === "--serve" ? "serve" : "");
    if (!key || values.has(key)) throw new Error("Invalid or duplicate option");
    values.set(key,match?.[2] ?? "true");
  }
  const mode = values.get("mode");
  const out = values.get("out");
  const serve = values.has("serve");
  if ((mode !== "fake" && mode !== "ollama") || !values.has("cases") || (serve ? !!out : !out) ||
      (values.has("load") && values.get("load") !== "50") || !/^[1-9]\d*$/.test(values.get("runs") ?? "1")) {
    throw new Error("Use --mode=fake|ollama --cases=file [--runs=N] [--load=50] [--counter=file] --out=file or --serve");
  }
  const report = await evaluate({ mode, cases:values.get("cases")!, runs:Number(values.get("runs") ?? 1),
    counter:values.get("counter"), serve, load:values.has("load") ? 50 : undefined });
  if (out) {
    await mkdir(dirname(out),{recursive:true});
    await writeFile(out,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
    console.log("mode="+mode, "tokenBudgetVerified="+report.tokenBudgetVerified, out);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
