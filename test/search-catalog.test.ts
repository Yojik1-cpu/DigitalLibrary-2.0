import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { searchCatalog, structuredSet } from "../src/search/catalog.js";
import { createTestDatabase } from "./database.js";

const sessionSecret = "search-catalog-test-secret";
const headers = { cookie: `dl_session=${createSessionToken("1", sessionSecret)}` };

function searchUrl(query: string, sort = "alphabetical"): string {
  return `/?${new URLSearchParams({ q: query, sort })}`;
}

function bookIds(html: string): string[] {
  return [...html.matchAll(/<a class="book-title" href="\/books\/(\d+)"/g)].map((match) => match[1]);
}

test("a blank search shows help without querying the catalog", async () => {
  let queries = 0;
  const app = buildApp({
    sessionSecret,
    database: {
      async query<Row>(sql: string) {
        queries += 1;
        assert.match(sql, /FROM users WHERE id/);
        return { rows: [{ id: "1", role: "reader", login: "reader" } as Row], rowCount: 1 };
      },
    },
  });
  try {
    const response = await app.inject({ url: searchUrl(" \t "), headers });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /Введите название, автора или описание книги/);
    assert.equal(queries, 1);
  } finally {
    await app.close();
  }
});

test("catalog search uses metadata independently of fragments, keeps sorting and escapes reasons", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    await database.pool.query(
      "INSERT INTO users (login, password_hash, role) VALUES ('reader', 'unused', 'reader')",
    );
    const { rows: [first, second, unrelated] } = await database.pool.query<{ id: string }>(
      `INSERT INTO books (title, author, description, tags, open_count) VALUES
         ('Атлас моря', 'Лавкрафт & Ко', 'Древний подводный город', ARRAY['Ужасы'], 1),
         ('Город в море', 'Лавкрафт & Ко', 'Скрытый подводный город', ARRAY['Ужасы'], 10),
         ('Город других', 'Другой автор', 'Новый подводный город', ARRAY['История'], 99),
         ('Океанские экспедиции', 'Анна Волкова', NULL, '{}', 0),
         ('Полярные экспедиции', 'Другой автор', NULL, '{}', 0)
       RETURNING id`,
    );
    const mixed = "Лавкрафт & Ко подводный город";
    const alphabetical = await app.inject({ url: searchUrl(mixed), headers });
    assert.equal(alphabetical.statusCode, 200);
    assert.deepEqual(bookIds(alphabetical.body), [first.id, second.id, unrelated.id]);
    assert.match(alphabetical.body, /Автор: Лавкрафт &amp; Ко/);
    assert.doesNotMatch(alphabetical.body, /Автор: Лавкрафт & Ко/);
    const sortHref = new URLSearchParams({ sort: "relevance", q: mixed }).toString()
      .replaceAll("&", "&amp;");
    assert.ok(alphabetical.body.includes(`href="/?${sortHref}"`));
    const ranked = await app.inject({ url: searchUrl(mixed, "relevance"), headers });
    assert.deepEqual(bookIds(ranked.body), [first.id, second.id, unrelated.id]);
    const allMatchingMetadata = await app.inject({ url: searchUrl("подводный"), headers });
    assert.deepEqual(new Set(bookIds(allMatchingMetadata.body)), new Set([first.id, second.id, unrelated.id]));
    const partial = await searchCatalog(database.pool, "экспедиц", "alphabetical");
    assert.deepEqual(partial.map(({ title }) => title), ["Океанские экспедиции", "Полярные экспедиции"]);
    const matches = await searchCatalog(database.pool, "Анна Волкова экспедиц", "alphabetical");
    assert.deepEqual(matches.map(({ title }) => title), ["Океанские экспедиции", "Полярные экспедиции"]);
    const noMatch = await app.inject({ url: searchUrl("космолёт"), headers });
    assert.match(noMatch.body, /По этому запросу ничего не найдено/);
    assert.equal((await database.pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
  } finally {
    await app.close();
    await database.close();
  }
});

test("rank titles, authors, word forms and at most two single edits without embeddings", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async (t) => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const { pool } = db;
  await migrate(pool);
  await pool.query(`INSERT INTO books(title,author,year,tags,description) VALUES
    ('1984','Джордж Оруэлл',1949,ARRAY['Антиутопия'],NULL),
    ('Преступление и наказание','Фёдор Достоевский',1866,'{}',NULL),
    ('Марсианские хроники','Рэй Брэдбери',1950,'{}',NULL),
    ('Весна','Афанасий Фет',NULL,'{}',NULL),
    ('Весна','Фёдор Тютчев',NULL,'{}',NULL),
    ('Мыс Тихий','Илья Ветров',NULL,'{}','Письмо из дальнего плавания'),
    ('Длинная дорога домой',NULL,NULL,'{}',NULL)`);
  const titles = async (q: string) => (await searchCatalog(pool, q, "relevance")).map(b => b.title);
  assert.deepEqual(await titles("1984 Рэй Брэдбери"), ["1984"]);
  assert.deepEqual((await searchCatalog(pool, "Тютчев весна", "relevance")).map(b => b.author),
    ["Фёдор Тютчев", "Афанасий Фет"]);
  assert.deepEqual(await titles("Дастоевский Преступлиние и наказание"), ["Преступление и наказание"]);
  assert.deepEqual(await titles("Брэдбери книга про толерантное государство"), []);
  assert.deepEqual(await titles("весточка от отца"), []);
  assert.deepEqual(await titles("Брэдбери"), ["Марсианские хроники"]);
  assert.deepEqual(await titles("ФЕДОР, Достоевский"), ["Преступление и наказание"]);
  assert.deepEqual(await titles("весной"), ["Весна", "Весна"]);
  assert.deepEqual(await titles("плавание"), ["Мыс Тихий"]);
  assert.deepEqual(await titles("1985"), []);
  assert.deepEqual(await titles("антиутопия １９４９"), ["1984"]);
  assert.deepEqual(await titles("дастаевский"), []);
  assert.deepEqual(await titles("длинная дарога домай"), ["Длинная дорога домой"]);
  assert.deepEqual(await titles("дленняя дарога домай"), []);
  assert.deepEqual(await titles("длиннаяя дарога домай"), []);
  await pool.query("UPDATE books SET title='Остров', tags='{}' WHERE year=1949");
  assert.deepEqual(await titles("1984"), []);
  assert.deepEqual(await titles("антиутопия"), []);
  assert.deepEqual(await titles("остров"), ["Остров"]);
  await pool.query("DELETE FROM books WHERE year=1949");
  assert.deepEqual(await titles("остров"), []);
});

test("catalog pages count the entire lexical result and reject invalid parameters", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const db = await createTestDatabase();
  const app = buildApp({ database: db.pool, sessionSecret });
  t.after(async () => { await app.close(); await db.close(); });
  await migrate(db.pool);
  await db.pool.query("INSERT INTO users(login,password_hash,role) VALUES ('reader','unused','reader')");
  await db.pool.query("INSERT INTO books(title) SELECT 'Полка '||n FROM generate_series(1,13) n");
  const base = "/api/search/catalog?branch=lexical&q=" + encodeURIComponent("Полка") + "&size=6";
  assert.equal((await app.inject({ url: base })).statusCode, 401);
  const seen = new Set<string>();
  for (const [page, length] of [[1,6], [2,6], [3,1], [4,0]]) {
    const response = await app.inject({ url: base + "&page=" + page, headers });
    assert.equal(response.statusCode, 200);
    const data = response.json();
    assert.equal(data.total, 13);
    assert.equal(data.items.length, length);
    assert.equal(data.page, page);
    assert.equal(data.size, 6);
    for (const item of data.items) {
      assert.ok(!("passage" in item));
      seen.add(item.id);
    }
    const html = await app.inject({ url: searchUrl("Полка") + "&size=6&page=" + page, headers });
    assert.deepEqual(bookIds(html.body), data.items.map((row: {id:string}) => row.id));
    if (page === 2) {
      assert.match(html.body, /aria-current="page"[^>]*>2<\/a>/);
      assert.match(html.body, /page=3/);
    }
  }
  assert.equal(seen.size, 13);
  for (const bad of ["page=0","page=1.5","page=1e2","page=9007199254740991","size=97","branch=semantic"]) {
    const response = await app.inject({ headers, url: "/api/search/catalog?q=a&" + bad });
    assert.equal(response.statusCode, 400);
  }
  const empty = await app.inject({ headers, url: "/api/search/catalog?q=%20" });
  assert.equal(empty.json().total, 0);
});


test("structured catalog filters bind values independently and use indexed full text only for content", () => {
  const criteria = { title: "Весна", author: "Раскольников", content: "жизнь канареек", tag: "птицы", description: "рассказ", year: "1901", contentMode: "phrase" as const };
  const { sql, values } = structuredSet(criteria);
  assert.match(sql, /t\.field='title'/);
  assert.match(sql, /t\.field='author'/);
  assert.match(sql, /t\.field='tag'/);
  assert.match(sql, /t\.field='description'/);
  assert.match(sql, /phraseto_tsquery/);
  assert.match(sql, /to_tsvector\('russian'::regconfig, catalog_normalize\(s\.plain_text\)\)/);
  assert.match(sql, /b\.year=\$\d+::int/);
  assert.deepEqual(values, [["весна"], "весна", ["раскольников"], "раскольников", ["птицы"], ["рассказ"], "1901", "жизнь канареек"]);
  assert.doesNotMatch(sql, /раскольников|канареек/);
  const scope = structuredSet(criteria, false);
  assert.doesNotMatch(scope.sql, /sections|tsquery|embedding/);
  assert.deepEqual(scope.values, values.slice(0, -1));
  assert.match(structuredSet({content:"птицы"}).sql, /plainto_tsquery/);
});

test("the default catalog route requires no worker or revision lookup and rejects disabled semantic mode", async t => {
  const calls: string[] = [];
  const app = buildApp({ sessionSecret, database: {
    async query<Row>(sql: string) {
      calls.push(sql);
      if (sql.includes("FROM users WHERE id")) return { rows: [{ id: "1", role: "reader", login: "reader" } as Row], rowCount: 1 };
      assert.match(sql, /WITH found AS MATERIALIZED/);
      assert.match(sql, /t\.field='author'/);
      assert.match(sql, /FROM sections s/);
      assert.doesNotMatch(sql, /embedding|book_search_index/);
      return { rows: [{ id: null, total: 0 } as Row], rowCount: 1 };
    },
  } });
  t.after(() => app.close());
  const params = new URLSearchParams({ author: "Раскольников", content: "жизнь канареек" });
  const response = await app.inject({ url: `/api/search/catalog?${params}`, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().total, 0);
  assert.equal(response.json().revision, "");
  assert.equal(calls.length, 2);
  const disabled = await app.inject({ url: `/api/search/catalog?${params}&branch=semantic&revision=x`, headers });
  assert.equal(disabled.statusCode, 400);
  assert.equal(calls.length, 3);
});
