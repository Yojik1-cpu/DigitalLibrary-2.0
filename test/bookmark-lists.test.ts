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
    for (const url of ["/my-bookmarks/local", bookPath]) {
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

    for (const url of ["/my-bookmarks/local", bookPath]) {
      const page = await app.inject({ url, headers });
      assert.match(page.body, /Закладок пока нет/);
    }
    assert.equal((await app.inject({ url: "/my-bookmarks" })).headers.location, "/login");
  } finally {
    await app.close();
    await database.close();
  }
});

test("my bookmarks opens each placement from its own folder", {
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
    const { rows: [group, empty] } = await database.pool.query<{ id: string }>(
      "INSERT INTO groups (owner_id, name) VALUES ($1, 'Group <1>'), ($1, 'Empty group') RETURNING id", [reader.id],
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
    await database.pool.query("UPDATE bookmarks SET start_offset = 1, end_offset = 4 WHERE id = $1", [shared.id]);
    const token = createSessionToken(reader.id, sessionSecret);
    const headers = { cookie: `dl_session=${token}` };
    const open = (url: string) => app.inject({ url, headers });
    const page = await open("/my-bookmarks");
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /href="\/my-bookmarks\/local"[\s\S]*?Общие закладки[\s\S]*?Закладок: 2/);
    assert.ok(page.body.includes(`href="/my-bookmarks/${group.id}"`));
    assert.match(page.body, /Group &lt;1&gt;/);
    assert.doesNotMatch(page.body, /Only in the book|Only in the group|Shared bookmark/);

    const localPage = await open("/my-bookmarks/local");
    assert.match(localPage.body, /Only in the book/);
    assert.match(localPage.body, /Shared bookmark/);
    assert.ok(localPage.body.includes('&amp;offset=1&amp;endOffset=4"'));
    assert.doesNotMatch(localPage.body, /Only in the group|Открыть в группе/);
    const groupedPage = await open(`/my-bookmarks/${group.id}`);
    assert.match(groupedPage.body, /Only in the group/);
    assert.doesNotMatch(groupedPage.body, /Only in the book|Открыть в читалке/);
    assert.equal(groupedPage.body.match(/Shared bookmark/g)?.length, 1);
    assert.ok(groupedPage.body.includes(`&amp;offset=1&amp;endOffset=4&amp;groupId=${group.id}`));
    assert.match((await open(`/my-bookmarks/${empty.id}`)).body, /Закладок пока нет/);
    assert.equal((await open("/my-bookmarks/missing")).statusCode, 404);

    const removed = await app.inject({
      method: "POST",
      url: `/my-bookmarks/${group.id}/${grouped.id}/delete`,
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      payload: `_csrf=${csrfTokenForSession(token, sessionSecret)}`,
    });
    assert.equal(removed.headers.location, `/my-bookmarks/${group.id}`);
    assert.doesNotMatch((await open(removed.headers.location!)).body, /Only in the group/);
  } finally {
    await app.close();
    await database.close();
  }
});
