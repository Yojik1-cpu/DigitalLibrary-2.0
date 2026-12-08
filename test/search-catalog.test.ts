import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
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
         ('Город других', 'Другой автор', 'Новый подводный город', ARRAY['История'], 99)
       RETURNING id`,
    );
    const mixed = "Лавкрафт & Ко подводный город";
    const alphabetical = await app.inject({ url: searchUrl(mixed), headers });
    assert.equal(alphabetical.statusCode, 200);
    assert.deepEqual(bookIds(alphabetical.body), [first.id, second.id]);
    assert.match(alphabetical.body, /Автор: Лавкрафт &amp; Ко/);
    assert.doesNotMatch(alphabetical.body, /Автор: Лавкрафт & Ко/);
    const sortHref = new URLSearchParams({ sort: "popularity", q: mixed }).toString()
      .replaceAll("&", "&amp;");
    assert.ok(alphabetical.body.includes(`href="/?${sortHref}"`));
    const popular = await app.inject({ url: searchUrl(mixed, "popularity"), headers });
    assert.deepEqual(bookIds(popular.body), [second.id, first.id]);
    const allMatchingMetadata = await app.inject({ url: searchUrl("подводный"), headers });
    assert.deepEqual(new Set(bookIds(allMatchingMetadata.body)), new Set([first.id, second.id, unrelated.id]));
    const noMatch = await app.inject({ url: searchUrl("космолёт"), headers });
    assert.match(noMatch.body, /По этому запросу ничего не найдено/);
    assert.equal((await database.pool.query("SELECT 1 FROM search_fragments")).rowCount, 0);
  } finally {
    await app.close();
    await database.close();
  }
});
