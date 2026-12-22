import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { createTestDatabase } from "./database.js";
import { insertLocalBookmark } from "./fixtures/bookmarks.js";

test("groups show only their own bookmark placements", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const sessionSecret = "group-bookmarks-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    const { rows: [reader, other] } = await database.pool.query<{ id: string }>(
      `INSERT INTO users (login, password_hash, role)
       VALUES ('reader', 'unused', 'reader'), ('other', 'unused', 'reader') RETURNING id`,
    );
    const { rows: [one, two] } = await database.pool.query<{ id: string }>(
      "INSERT INTO groups (owner_id, name) VALUES ($1, 'First'), ($1, 'Second') RETURNING id", [reader.id],
    );
    const { rows: [book] } = await database.pool.query<{ id: string }>(
      "INSERT INTO books (title) VALUES ('Shared book') RETURNING id",
    );
    await database.pool.query(
      "INSERT INTO group_books (group_id, book_id) VALUES ($1, $3), ($2, $3)", [one.id, two.id, book.id],
    );
    const local = await insertLocalBookmark(database.pool, reader.id, book.id);
    await database.pool.query("UPDATE bookmarks SET title = 'Personal note' WHERE id = $1", [local.id]);
    const { rows: [foreign] } = await database.pool.query<{ id: string }>(
      `INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset, title)
       SELECT $1, book_id, id, 0, 'Private note' FROM sections WHERE book_id = $2 RETURNING id`,
      [other.id, book.id],
    );
    await database.pool.query("INSERT INTO bookmark_placements (bookmark_id, book_id) VALUES ($1, $2)", [foreign.id, book.id]);
    const { rows: [scoped] } = await database.pool.query<{ id: string }>(
      `INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset, title)
       SELECT $1, book_id, id, 0, 'Group note' FROM sections WHERE book_id = $2 RETURNING id`,
      [reader.id, book.id],
    );
    await database.pool.query(
      "INSERT INTO bookmark_placements (bookmark_id, book_id, group_id) VALUES ($1, $2, $3)", [scoped.id, book.id, one.id],
    );
    const { rows: [shared] } = await database.pool.query<{ id: string }>(
      `INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset, title)
       SELECT $1, book_id, id, 0, 'Shared note' FROM sections WHERE book_id = $2 RETURNING id`,
      [reader.id, book.id],
    );
    await database.pool.query(
      "INSERT INTO bookmark_placements (bookmark_id, book_id, group_id) VALUES ($1, $2, NULL), ($1, $2, $3), ($1, $2, $4)",
      [shared.id, book.id, one.id, two.id],
    );
    const token = createSessionToken(reader.id, sessionSecret);
    const headers = { cookie: `dl_session=${token}` };
    const group = (id: string) => app.inject({ url: `/my-groups/${id}`, headers });
    const formHeaders = { ...headers, "content-type": "application/x-www-form-urlencoded" };
    const csrf = csrfTokenForSession(token, sessionSecret);
    const mutate = (url: string) => app.inject({
      method: "POST", url, headers: formHeaders, payload: `_csrf=${csrf}`,
    });

    const first = await group(one.id);
    const second = await group(two.id);
    for (const [page, id] of [[first, one.id], [second, two.id]] as const) {
      assert.ok(page.body.includes(`class="book-title" href="/books/${book.id}?groupId=${id}"`));
      const card = await app.inject({ url: `/books/${book.id}?groupId=${id}`, headers });
      assert.equal(card.statusCode, 200);
      assert.ok(card.body.includes(`href="/reader/${book.id}?groupId=${id}"`));
      assert.ok(card.body.includes(`href="/reader/${book.id}?entry=continue&amp;groupId=${id}"`));
    }
    const foreignHeaders = {cookie: `dl_session=${createSessionToken(other.id, sessionSecret)}`};
    assert.equal((await app.inject({url: `/books/${book.id}?groupId=${one.id}`, headers: foreignHeaders})).statusCode, 404);
    assert.equal((await app.inject({url: `/books/${book.id}?groupId=bad`, headers})).statusCode, 404);
    assert.doesNotMatch(first.body + second.body, /Personal note|Открыть в читалке/);
    assert.match(first.body, /Group note/);
    assert.ok(first.body.includes(`&amp;groupId=${one.id}`));
    assert.ok(!first.body.includes(`&amp;groupId=${two.id}`));
    assert.doesNotMatch(second.body, /Group note/);
    assert.match(first.body, /Shared note/);
    assert.match(second.body, /Shared note/);
    assert.doesNotMatch(first.body + second.body, /Private note/);

    const foreignRequest = await app.inject({
      url: `/my-groups/${one.id}`, headers: { cookie: `dl_session=${createSessionToken(other.id, sessionSecret)}` },
    });
    assert.equal(foreignRequest.statusCode, 403);
    assert.equal((await mutate(`/my-groups/${one.id}/bookmarks/${scoped.id}/remove-placement`)).statusCode, 303);
    assert.doesNotMatch((await group(one.id)).body, /Group note/);
    assert.equal((await mutate(`/my-groups/${one.id}/bookmarks/${shared.id}/remove-placement`)).statusCode, 303);
    assert.match((await group(one.id)).body, /Закладок пока нет/);
    assert.match((await group(two.id)).body, /Shared note/);
    assert.equal((await mutate(`/my-groups/${two.id}/books/${book.id}/remove`)).statusCode, 303);
    assert.match((await group(two.id)).body, /Закладок пока нет/);
    assert.equal((await app.inject({url: `/books/${book.id}?groupId=${two.id}`, headers})).statusCode, 404);
    assert.equal((await app.inject({url: `/books/${book.id}`, headers})).statusCode, 200);
    const localList = await app.inject({ url: "/my-bookmarks/local", headers });
    assert.match(localList.body, /Personal note/);
    assert.match(localList.body, /Shared note/);

    assert.equal((await mutate(`/my-bookmarks/${local.id}/delete`)).statusCode, 303);
    assert.doesNotMatch((await app.inject({ url: "/my-bookmarks/local", headers })).body, /Personal note/);
  } finally {
    await app.close();
    await database.close();
  }
});
