import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { insertBook } from "../src/books/store.js";
import { createTestDatabase } from "./database.js";
import { twoSectionBook } from "./fixtures/books.js";

test("reader opening and displayed position", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async (t) => {
  const database = await createTestDatabase();
  const sessionSecret = "reading-state-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  t.after(async () => {
    await app.close();
    await database.close();
  });
  await migrate(database.pool);
  const users = await database.pool.query<{ id: string }>(
    `INSERT INTO users (login, password_hash, role)
     VALUES ('alice', '-', 'reader'), ('bob', '-', 'reader'), ('lib', '-', 'librarian')
     RETURNING id`,
  );
  const [alice, bob, librarian] = users.rows.map(({ id }) =>
    `dl_session=${createSessionToken(id, sessionSecret)}`);
  const book = await insertBook(database.pool, {
    ...twoSectionBook,
    sections: [
      { ...twoSectionBook.sections[0], plainText: "A📚B", safeHtml: "<p>A📚B</p>" },
      twoSectionBook.sections[1],
    ],
  });
  const other = await insertBook(database.pool, twoSectionBook);
  const [first, second] = book.sections.map(({ id }) => id);
  const base = `/api/books/${book.id}`;
  const read = (cookie: string) => app.inject({ url: base + "/position", headers: { cookie } });
  const reader = async (cookie: string) => {
    const state = await read(cookie);
    assert.equal(state.statusCode, 200);
    const headers = { cookie, "x-csrf-token": state.json().csrfToken as string };
    return {
      open: (openId: string) => app.inject({
        method: "POST", url: base + "/open", headers, payload: { openId },
      }),
      show: (openId: string, sequence: number, sectionId: string, offset: number) => app.inject({
        method: "PUT", url: base + "/position", headers, payload: { openId, sequence, sectionId, offset },
      }),
      position: async () => (await read(cookie)).json().position,
    };
  };
  const a = await reader(alice);
  const b = await reader(bob);
  const count = async () => Number((await database.pool.query(
    "SELECT open_count FROM books WHERE id = $1", [book.id],
  )).rows[0].open_count);

  await t.test("prefetch and state reads leave both values untouched", async () => {
    const page = await app.inject({
      url: `/books/${book.id}/read`, headers: { cookie: alice, purpose: "prefetch" },
    });
    assert.equal(page.statusCode, 200);
    assert.equal(await a.position(), null);
    assert.equal(await count(), 0);
  });

  await t.test("concurrent retries count once, another opening counts again", async () => {
    const replies = await Promise.all([a.open("tab-a"), a.open("tab-a"), a.open("tab-b")]);
    assert.deepEqual(replies.map(r => r.statusCode), [204, 204, 204]);
    assert.equal(await count(), 2);
    assert.equal(await a.position(), null);
  });

  await t.test("returning to a cached page saves it, stale or duplicate sequences cannot overwrite it", async () => {
    assert.equal((await a.show("tab-a", 0, first, 4)).statusCode, 204);
    assert.deepEqual(await a.position(), { sectionId: first, offset: 4 });
    assert.equal((await a.show("tab-a", 1, second, 2)).statusCode, 204);
    assert.equal((await a.show("tab-a", 2, first, 4)).statusCode, 204);
    assert.equal((await a.show("tab-a", 2, second, 1)).statusCode, 204);
    assert.deepEqual(await a.position(), { sectionId: first, offset: 4 });
    assert.equal((await a.show("tab-b", 0, second, 0)).statusCode, 204);
    assert.equal((await a.show("tab-a", 1, first, 0)).statusCode, 204);
    assert.deepEqual(await a.position(), { sectionId: second, offset: 0 });
    const replies = await Promise.all([a.show("tab-a", 4, second, 4), a.show("tab-a", 3, first, 0)]);
    assert.deepEqual(replies.map(r => r.statusCode), [204, 204]);
    assert.deepEqual(await a.position(), { sectionId: second, offset: 4 });
    assert.equal(await count(), 2);
  });

  await t.test("invalid writes preserve the place and do not consume the sequence", async () => {
    assert.equal((await a.show("unknown", 5, first, 0)).statusCode, 404);
    assert.equal((await a.show("tab-a", 5, other.sections[0].id, 0)).statusCode, 404);
    assert.equal((await a.show("tab-a", 5, first, 5)).statusCode, 400);
    assert.equal((await a.show("tab-a", -1, first, 0)).statusCode, 400);
    assert.deepEqual(await a.position(), { sectionId: second, offset: 4 });
    assert.equal((await a.show("tab-a", 5, first, 3)).statusCode, 204);
    assert.deepEqual(await a.position(), { sectionId: first, offset: 3 });
  });

  await t.test("a different reader has independent openings and positions", async () => {
    assert.equal(await b.position(), null);
    assert.equal((await b.show("tab-a", 0, first, 0)).statusCode, 404);
    assert.equal((await b.open("tab-a")).statusCode, 204);
    assert.equal((await b.show("tab-a", 0, second, 1)).statusCode, 204);
    assert.deepEqual(await a.position(), { sectionId: first, offset: 3 });
    assert.deepEqual(await b.position(), { sectionId: second, offset: 1 });
    assert.equal(await count(), 3);
  });

  await t.test("authenticated reader and CSRF are required for writes", async () => {
    for (const [method, path] of [["POST", "/open"], ["PUT", "/position"]] as const) {
      const url = base + path;
      assert.equal((await app.inject({ method, url })).statusCode, 401);
      assert.equal((await app.inject({ method, url, headers: { cookie: librarian } })).statusCode, 403);
      assert.equal((await app.inject({ method, url, headers: { cookie: alice } })).statusCode, 400);
    }
    assert.equal(await count(), 3);
  });

  await t.test("deleting the book clears both tables and prevents subsequent saves", async () => {
    await database.pool.query("DELETE FROM books WHERE id = $1", [book.id]);
    assert.equal((await read(alice)).statusCode, 404);
    assert.equal((await a.open("tab-a")).statusCode, 404);
    assert.equal((await a.show("tab-b", 20, first, 0)).statusCode, 404);
    for (const table of ["reading_opens", "reading_places"]) {
      assert.equal((await database.pool.query(`SELECT 1 FROM ${table}`)).rowCount, 0);
    }
  });
});
