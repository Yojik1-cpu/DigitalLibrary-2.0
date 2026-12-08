import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { createTestDatabase } from "./database.js";
import { insertLocalBookmark } from "./fixtures/bookmarks.js";

test("reader lists show only owned bookmarks and remove them from both views", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const sessionSecret = "bookmark-lists-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    const { rows: [reader, other] } = await database.pool.query<{ id: string }>(
      `INSERT INTO users (login, password_hash, role)
       VALUES ('reader', 'unused', 'reader'), ('other', 'unused', 'reader') RETURNING id`,
    );
    const { rows: [book, otherBook] } = await database.pool.query<{ id: string }>(
      "INSERT INTO books (title) VALUES ('Book <1>'), ('Other book') RETURNING id",
    );
    const own = await insertLocalBookmark(database.pool, reader.id, book.id);
    const foreign = await insertLocalBookmark(database.pool, other.id, otherBook.id);
    await database.pool.query("UPDATE bookmarks SET title = $1 WHERE id = $2", ["<script>Mine</script>", own.id]);
    await database.pool.query("UPDATE bookmarks SET title = $1 WHERE id = $2", ["Private bookmark", foreign.id]);
    const { rows: [position] } = await database.pool.query<{ section_id: string }>(
      "SELECT section_id FROM bookmarks WHERE id = $1", [own.id],
    );

    const token = createSessionToken(reader.id, sessionSecret);
    const headers = { cookie: `dl_session=${token}` };
    const bookPath = `/books/${book.id}/bookmarks`;
    for (const url of ["/my-bookmarks", bookPath]) {
      const page = await app.inject({ url, headers });
      assert.equal(page.statusCode, 200);
      assert.match(page.body, /Book &lt;1&gt;/);
      assert.match(page.body, /&lt;script&gt;Mine&lt;\/script&gt;/);
      assert.doesNotMatch(page.body, /<script>Mine/);
      assert.doesNotMatch(page.body, /Private bookmark|Other book/);
      assert.ok(page.body.includes(`href="/reader/${book.id}?sectionId=${position.section_id}&amp;offset=0"`));
    }

    const csrf = csrfTokenForSession(token, sessionSecret);
    const formHeaders = { ...headers, "content-type": "application/x-www-form-urlencoded" };
    const remove = (path: string, id: string) => app.inject({
      method: "POST", url: `${path}/${id}/delete`, headers: formHeaders, payload: `_csrf=${csrf}`,
    });
    assert.equal((await remove("/my-bookmarks", foreign.id)).statusCode, 404);
    assert.equal((await remove(`/books/${otherBook.id}/bookmarks`, own.id)).statusCode, 404);
    const removed = await remove(bookPath, own.id);
    assert.equal(removed.statusCode, 303);
    assert.equal(removed.headers.location, bookPath);

    for (const url of ["/my-bookmarks", bookPath]) {
      const page = await app.inject({ url, headers });
      assert.match(page.body, /Закладок пока нет/);
    }
    assert.equal((await app.inject({ url: "/my-bookmarks" })).headers.location, "/login");
  } finally {
    await app.close();
    await database.close();
  }
});

test("my bookmarks group placements without duplicating cards", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const sessionSecret = "grouped-bookmarks-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    const { rows: [reader] } = await database.pool.query<{ id: string }>(
      "INSERT INTO users (login, password_hash, role) VALUES ('reader', 'unused', 'reader') RETURNING id",
    );
    const { rows: [book] } = await database.pool.query<{ id: string }>(
      "INSERT INTO books (title) VALUES ('Book') RETURNING id",
    );
    const local = await insertLocalBookmark(database.pool, reader.id, book.id);
    await database.pool.query("UPDATE bookmarks SET title = 'Only in the book' WHERE id = $1", [local.id]);
    const { rows: [group] } = await database.pool.query<{ id: string }>(
      "INSERT INTO groups (owner_id, name) VALUES ($1, 'Group <1>') RETURNING id", [reader.id],
    );
    await database.pool.query("INSERT INTO group_books (group_id, book_id) VALUES ($1, $2)", [group.id, book.id]);
    const { rows: [grouped, shared] } = await database.pool.query<{ id: string }>(
      `INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset, title)
       SELECT reader_id, book_id, section_id, 0, titles.title
       FROM bookmarks CROSS JOIN (VALUES ('Only in the group'), ('Shared bookmark')) AS titles(title)
       WHERE id = $1 RETURNING id`, [local.id],
    );
    await database.pool.query(
      "INSERT INTO bookmark_placements (bookmark_id, book_id, group_id) VALUES ($1, $3, $4), ($2, $3, $4), ($2, $3, NULL)",
      [grouped.id, shared.id, book.id, group.id],
    );
    const token = createSessionToken(reader.id, sessionSecret);
    const page = await app.inject({ url: "/my-bookmarks", headers: { cookie: `dl_session=${token}` } });
    assert.equal(page.statusCode, 200);
    const sections = page.body.match(/<section class="bookmark-list-section"[\s\S]*?<\/section>/g) ?? [];
    assert.equal(sections.length, 3);
    assert.match(sections[0], /В книге<\/h2>[\s\S]*?Only in the book/);
    assert.match(sections[1], /Группа «Group &lt;1&gt;»<\/h2>[\s\S]*?Only in the group/);
    assert.match(sections[2], /В нескольких местах<\/h2>[\s\S]*?Shared bookmark/);
    assert.match(sections[2], /Открыть в читалке[\s\S]*?Открыть в группе «Group &lt;1&gt;»/);
    assert.equal(page.body.match(/Shared bookmark/g)?.length, 1);
  } finally {
    await app.close();
    await database.close();
  }
});
