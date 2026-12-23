import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { EmbeddingQueue } from "../src/embedding/queue.js";
import { createTestDatabase } from "./database.js";
import { SearchResults } from "../src/search/search-results.js";

const options = { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set" };
const sessionSecret = "search-flow-test";
const headers = { cookie: "dl_session=" + createSessionToken("1",sessionSecret) };
const adapterUrl = new URL(import.meta.url.endsWith(".ts") ? "./fixtures/embedding-adapter.ts" : "./fixtures/embedding-adapter.js",import.meta.url);
const profile = { id:"test-worker", dimensions:2, maxDistance:0.25, candidates:128 };
const base = "/api/search/catalog?size=1&q=" + encodeURIComponent("кит");

async function setup(t: TestContext) {
  const { pool, close } = await createTestDatabase();
  const queue = new EmbeddingQueue({ adapterUrl, timeoutMs: 1800 });
  const app = buildApp({ database:pool, sessionSecret, embeddingQueue:queue, searchProfile:profile });
  t.after(async () => { await app.close(); await close(); });
  await migrate(pool);
  await pool.query(`
    INSERT INTO users(login,password_hash,role) VALUES ('reader','unused','reader'),('other','unused','reader');
    INSERT INTO books(title) SELECT 'Кит '||n FROM generate_series(1,100) n;
    INSERT INTO books(title) VALUES ('Якорь'),('Бриз');
    INSERT INTO sections(book_id,ordinal,title,plain_text,safe_html)
      SELECT id,1,'Берег','😀 Кит у берега','<p>😀 Кит у берега</p>' FROM books WHERE id>=100;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions)
      SELECT book_id,'text','ready','test-worker',2 FROM sections WHERE book_id<102;
    INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
      SELECT book_id,id,3,15,'Кит у берега','[1,3]','x','test-worker',2 FROM sections WHERE book_id<102;
    INSERT INTO book_search_index(book_id,kind,status,profile,dimensions,embedding,fingerprint)
      VALUES (102,'metadata','ready','test-worker',2,'[1,3]','x');
    INSERT INTO groups(owner_id,name) VALUES (1,'Море');
    INSERT INTO group_books(group_id,book_id) VALUES (1,101);
  `);
  const original = queue.embed.bind(queue);
  const calls: string[] = [];
  queue.embed = async text => { calls.push(text); return original(text); };
  const get = (url: string, auth=headers) => app.inject({ url,headers:auth });
  return { app, pool, queue, calls, get };
}

test("catalog and passage results are scoped, revision checked and reused without repeated embedding", options, async t => {
  const { get, pool, calls } = await setup(t);
  const fast = (await get(base + "&branch=lexical")).json();
  assert.equal(fast.total,100);
  assert.ok(fast.revision);
  assert.equal(calls.length,0);
  const start = base + "&branch=semantic&revision=" + fast.revision;
  const first = (await get(start)).json();
  assert.equal(first.status,"found");
  assert.equal(first.total,3);
  assert.equal(first.items[0].id,"100", "ordinary catalogue hits can also rank on the semantic shelf");
  assert.ok(first.items[0].passage);
  assert.ok(!JSON.stringify(first).includes("embedding"));
  assert.ok(first.resultId);
  const cached = base + "&branch=semantic&resultId=" + first.resultId;
  const second = (await get(cached + "&page=2")).json();
  assert.equal(second.items[0].id,"101");
  assert.ok(second.items[0].passage);
  const third = (await get(cached + "&page=3")).json();
  assert.equal(third.items[0].id,"102");
  assert.ok(!third.items[0].passage);
  assert.equal((await get(cached + "&sort=alphabetical")).json().items[0].id, "102");
  const link = "/api/books/101/search?branch=semantic&source=catalog&resultId=" + first.resultId;
  const opened = (await get(link)).json();
  assert.equal(opened.hit.position.offset,3);
  assert.equal(opened.hit.chapter,"Берег");
  assert.equal((await get(link.replace("101","102"))).statusCode,404);
  assert.equal((await get(link + "&groupId=1")).statusCode,403);
  for (const id of ["1","2"]) {
    const other = { cookie: "dl_session=" + createSessionToken(id,sessionSecret,Date.now()-3500) };
    assert.equal((await get(cached,other)).statusCode,403);
    assert.equal((await get(link,other)).statusCode,403);
  }
  assert.equal((await get(cached.replace(encodeURIComponent("кит"),"other"))).statusCode,403);
  await pool.query("UPDATE books SET open_count=open_count+1 WHERE id=101");
  assert.equal((await get(cached)).statusCode,200);
  assert.deepEqual(calls,["кит"]);
  await pool.query("UPDATE sections SET plain_text='новая версия' WHERE book_id=101");
  assert.equal((await get(link)).statusCode,409);
  assert.equal((await get(cached)).statusCode,409);
  assert.equal((await get(start)).statusCode,409);
  assert.equal(calls.length,1);
});

test("in-book AI follows exact results, honors the group and rejects stale or broken coordinates", options, async t => {
  const { pool, get, calls } = await setup(t);
  const book = "/api/books/101";
  assert.equal((await get(book+"/content")).json().searchAvailability,"ready");
  const query = book+"/search?groupId=1&q="+encodeURIComponent("кит");
  assert.equal((await get(query)).json().total,1);
  assert.equal((await get(book+"/search?q=%20&branch=semantic")).json().total,0);
  assert.deepEqual(calls,[]);
  const merged = (await get(query+"&branch=semantic")).json();
  assert.equal(merged.total,1, "an exact quote can also be the nearest passage");
  assert.equal(merged.status,"found");
  assert.equal(merged.hits[0].match,"semantic");
  assert.deepEqual(calls,["кит"]);
  const meaning = book+"/search?groupId=1&q=sea&branch=semantic";
  const page = (await get(meaning)).json();
  assert.equal(page.hits[0].match,"semantic");
  const more = meaning+"&resultId="+page.resultId;
  assert.equal((await get(more)).statusCode,200);
  assert.equal(calls.length,2);
  await pool.query("DELETE FROM group_books WHERE group_id=1");
  assert.equal((await get(more)).statusCode,404);
  await pool.query("UPDATE search_fragments SET start_offset=1 WHERE book_id=101");
  const fast = (await get(base)).json();
  const first = (await get(base+"&branch=semantic&revision="+fast.revision)).json();
  const result = await get(book+"/search?source=catalog&branch=semantic&resultId="+first.resultId);
  assert.equal(result.statusCode,409);
  await pool.query("DELETE FROM books WHERE id=101");
  assert.equal((await get(book+"/search?source=catalog&branch=semantic&resultId="+first.resultId)).statusCode,404);
});

test("result keys expire and oldest entries are evicted", () => {
  let now = 0;
  const results = new SearchResults(1,100,()=>now);
  const scope = { owner:"reader", context:"catalog", profile:"v", query:"q", revision:"a" };
  const a = results.save(scope, [], false);
  const b = results.save(scope, [], false);
  assert.equal(results.read(a,scope).code,409);
  assert.equal(results.read(b,scope).code,200);
  assert.equal(results.read(b,{...scope,profile:"other"}).code,409);
  now = 100;
  assert.equal(results.read(b,scope).code,409);
});

test("server markup and a fast card do not wait for the worker or offer an unverified passage", options, async t => {
  const { get, calls } = await setup(t);
  const html = await get("/?q=" + encodeURIComponent("кит"));
  assert.match(html.body, /data-catalog-shelf/);
  assert.match(html.body, /data-semantic-shelf/);
  assert.doesNotMatch((await get("/books/100?view=dialog")).body, /Перейти к фрагменту/);
  assert.deepEqual(calls, []);
});

test("Мыс Тихий opens the verified letter twice without a second embedding or a position write", options, async t => {
  const { get, pool, calls } = await setup(t);
  const query = "весточка от отца";
  const text = "В конверте лежала фотография нашего дома.";
  await pool.query("UPDATE books SET title='Мыс Тихий' WHERE id=101");
  await pool.query("UPDATE sections SET plain_text=$1,safe_html=$1 WHERE book_id=101",[text]);
  await pool.query("UPDATE book_search_index SET status='ready' WHERE book_id=101 AND kind='text'");
  await pool.query(`INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
    SELECT book_id,id,0,$1,$2,$3,'letter','test-worker',2 FROM sections WHERE book_id=101
    ON CONFLICT DO NOTHING`,[text.length,text,JSON.stringify([1,query.length])]);
  const start = "/api/search/catalog?q="+encodeURIComponent(query);
  const fast = (await get(start)).json();
  assert.equal(fast.total,0);
  const result = (await get(start+"&branch=semantic&revision="+fast.revision)).json();
  assert.equal(result.items[0].title,"Мыс Тихий");
  const url = "/api/books/101/search?branch=semantic&source=catalog&resultId="+result.resultId;
  const before = (await get("/api/books/101/position")).json().position;
  for (let i=0;i<2;i++) assert.equal((await get(url)).json().hit.snippet,text);
  assert.deepEqual((await get("/api/books/101/position")).json().position, before);
  assert.deepEqual(calls,[query]);
});

test("a hung or crashed worker does not block section reads or move the reader", options, async t => {
  const { get, calls } = await setup(t);
  const book = "/api/books/101";
  const state = async () => (await get(book+"/position")).json().position;
  const before = await state();
  const search = (q: string) => get(book+"/search?branch=semantic&q="+q).then(response => response.json());
  const started = Date.now();
  let finished = false;
  const hanging = search("hang").finally(() => { finished = true; });
  while (!calls.length && Date.now()-started < 1200) await new Promise(resolve => setTimeout(resolve,10));
  assert.equal(calls[0],"hang");
  assert.equal((await get(book+"/sections/2")).statusCode,200);
  assert.equal((await get(book+"/search?q="+encodeURIComponent("кит"))).json().total,1);
  assert.equal(finished,false);
  assert.equal((await hanging).reason,"timeout");
  assert.ok(Date.now()-started < 5000);
  assert.equal((await search("sea")).status,"found");
  assert.equal((await search("crash")).status,"unavailable");
  assert.equal((await search("sea")).status,"found");
  assert.deepEqual(await state(),before);
});

test("background indexing preserves catalog revisions and already ranked pages", options, async t => {
  const { get, pool, calls } = await setup(t);
  await pool.query("INSERT INTO book_search_index(book_id,kind) VALUES (1,'metadata')");
  const revision = (await get(base)).json().revision;
  await pool.query("UPDATE book_search_index SET profile='test-worker',dimensions=2 WHERE book_id=1");
  const first = (await get(base + "&branch=semantic&revision=" + revision)).json();
  assert.ok(first.resultId);
  assert.equal(first.partial, true);
  await pool.query("UPDATE book_search_index SET status='ready',fingerprint='x',embedding='[1,3]' WHERE book_id=1");
  assert.equal((await get(base)).json().revision, revision);
  const cached = await get(base + "&branch=semantic&page=2&resultId=" + first.resultId);
  assert.equal(cached.statusCode, 200);
  assert.equal(cached.json().items[0].id, "101");
  assert.equal(calls.length, 1);
});

test("a change while embedding invalidates the response before a key is published", options, async t => {
  const { get, pool, queue } = await setup(t);
  const revision = (await get(base)).json().revision;
  const embed = queue.embed.bind(queue);
  queue.embed = async text => {
    await pool.query("UPDATE books SET description='Новая аннотация' WHERE id=101");
    return embed(text);
  };
  const changed = await get(base + "&branch=semantic&revision=" + revision);
  assert.equal(changed.statusCode,409);
  assert.equal(changed.json().resultId,undefined);
});

test("advanced catalog uses AND between metadata and text, and never invokes the worker by default", options, async t => {
  const { get, pool, calls } = await setup(t);
  await pool.query(`
    UPDATE books SET author='Раскольников' WHERE id IN (101,102);
    UPDATE books SET author='Другой автор' WHERE id=100;
    UPDATE sections SET plain_text='Жизнь канареек у берега' WHERE book_id IN (100,101);
    UPDATE book_search_index SET status='ready' WHERE kind='text' AND book_id IN (100,101);
    UPDATE books SET tags=ARRAY['Птицы'],description='Дневник орнитолога',year=1901 WHERE id=101;
  `);
  const query = "/api/search/catalog?" + new URLSearchParams({
    author: "Раскольников", content: "жизнь канареек", tag:"птицы", description:"орнитолога", year:"1901",
  });
  const result = await get(query);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json().items.map((book: {id:string}) => book.id), ["101"]);
  assert.equal((await get(query + "&title=несуществующая")).json().total, 0);
  assert.equal((await get(query.replace("1901","1902"))).json().total, 0);
  const words = "/api/search/catalog?author=Раскольников&content=" + encodeURIComponent("канареек жизнь");
  assert.equal((await get(words)).json().total, 1);
  assert.equal((await get(words + "&contentMode=phrase")).json().total, 0);
  assert.equal((await get(query + "&contentMode=phrase")).json().total, 1);
  assert.equal((await get("/api/search/catalog?content=" + encodeURIComponent("канареек"))).json().total, 2);
  assert.equal((await get(query + "&branch=semantic&revision=x")).statusCode, 400);
  const html = await get("/?" + query.split("?")[1]);
  assert.match(html.body, /<details class="catalog-filter-panel" open>/);
  assert.match(html.body, /name="author"[^>]*value="Раскольников"/);
  assert.match(html.body, /name="semantic" value="1"\s*>/);
  assert.deepEqual(calls, []);
});

test("opt-in semantic content remains restricted to metadata and caches the full structured query", options, async t => {
  const { get, pool, calls } = await setup(t);
  await pool.query("UPDATE books SET author='Раскольников' WHERE id IN (101,102)");
  await pool.query("UPDATE books SET author='Другой автор' WHERE id=100");
  // Include a metadata-only vector: it must never be treated as book content.
  await pool.query("UPDATE book_search_index SET status='ready', embedding='[1,3]', fingerprint='x', profile='test-worker', dimensions=2 WHERE book_id=102 AND kind='metadata'");
  const base = "/api/search/catalog?" + new URLSearchParams({ author:"Раскольников", content:"sea", semantic:"1" });
  const fast = (await get(base)).json();
  assert.equal(fast.total, 0);
  assert.deepEqual(calls, []);
  const semantic = (await get(base + "&branch=semantic&revision=" + fast.revision)).json();
  assert.equal(semantic.total, 1);
  assert.equal(semantic.items[0].id, "101");
  assert.ok(semantic.items[0].passage);
  assert.deepEqual(calls, ["sea"]);
  const cached = base + "&branch=semantic&resultId=" + semantic.resultId;
  assert.equal((await get(cached)).statusCode, 200);
  assert.equal((await get(cached + "&title=Кит")).statusCode, 403);
  const passage = await get("/api/books/101/search?branch=semantic&source=catalog&resultId=" + semantic.resultId);
  assert.equal(passage.statusCode, 200);
  assert.equal(passage.json().query, "sea");
  assert.deepEqual(calls, ["sea"]);
});
test("in-book adaptive preview, extended offsets and pages share one scoped embedding", options, async t => {
  const { get, pool, calls } = await setup(t);
  await pool.query(`
    UPDATE sections SET plain_text=repeat('abcdefghij',100) WHERE book_id=101;
    DELETE FROM search_fragments WHERE book_id=101;
    INSERT INTO search_fragments(book_id,section_id,start_offset,end_offset,excerpt,embedding,fingerprint,profile,dimensions)
    SELECT 101,id,n*20,n*20+10,'abcdefghij','[-1,-3]','x','test-worker',2
    FROM sections CROSS JOIN generate_series(0,39) n WHERE book_id=101;
    UPDATE book_search_index SET status='ready' WHERE kind='text' AND book_id=101
  `);
  const url = "/api/books/101/search?branch=semantic&q=sea&size=10";
  const first=(await get(url)).json();
  assert.equal(first.status,"found"); assert.equal(first.total,5); assert.equal(first.available,40);
  assert.equal(first.hits.length,5); assert.equal(first.expanded,false); assert.equal(calls.length,1);
  assert.equal((await get(url+"&expanded=1")).statusCode,400);
  const expanded=url+"&expanded=1&resultId="+first.resultId;
  const fourth=(await get(expanded+"&page=4")).json();
  assert.equal(fourth.total,40); assert.equal(fourth.hits.length,10);
  assert.equal(fourth.hits[3].position.offset,660); assert.equal(calls.length,1);
  assert.equal((await get(expanded+"&page=5")).json().hits.length,0);
  assert.equal((await get(expanded.replace("/101/","/100/"))).statusCode,403);
  const compact=(await get(url+"&resultId="+first.resultId)).json();
  assert.equal(compact.hits.length,5); assert.equal(calls.length,1);
});
