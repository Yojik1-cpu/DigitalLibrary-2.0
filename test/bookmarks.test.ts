import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { createTestDatabase } from "./database.js";

test("bookmarks validate UTF-16 ranges, enforce ownership and follow their placements", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const sessionSecret = "bookmark-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    const { rows: [reader, other] } = await database.pool.query<{ id: string }>(
      `INSERT INTO users (login, password_hash, role)
       VALUES ('reader', 'unused', 'reader'), ('other', 'unused', 'reader') RETURNING id`,
    );
    const { rows: [book, otherBook] } = await database.pool.query<{ id: string }>(
      "INSERT INTO books (title) VALUES ('Book'), ('Other') RETURNING id",
    );
    const { rows: [section] } = await database.pool.query<{ id: string }>(
      `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
       VALUES ($1, 1, 'a😀b', '<p>a😀b</p>') RETURNING id`, [book.id],
    );
    const { rows: [group, foreignGroup] } = await database.pool.query<{ id: string }>(
      `INSERT INTO groups (owner_id, name) VALUES ($1, 'Mine'), ($2, 'Theirs') RETURNING id`,
      [reader.id, other.id],
    );
    await database.pool.query(
      "INSERT INTO group_books (group_id, book_id) VALUES ($1, $3), ($2, $3)",
      [group.id, foreignGroup.id, book.id],
    );

    function headers(readerId: string) {
      const token = createSessionToken(readerId, sessionSecret);
      return { cookie: `dl_session=${token}`, "x-csrf-token": csrfTokenForSession(token, sessionSecret) };
    }

    const create = (payload: Record<string, unknown> = {}, bookId = book.id) => app.inject({
      method: "POST",
      url: `/api/books/${bookId}/bookmarks`,
      headers: headers(reader.id),
      payload: { sectionId: section.id, offset: 1, ...payload },
    });
    const remove = (bookmarkId: string, readerId = reader.id) => app.inject({
      method: "DELETE", url: `/api/bookmarks/${bookmarkId}`, headers: headers(readerId),
    });

    assert.equal((await create({ title: "Emoji", endOffset: 5 })).statusCode, 400);
    assert.equal((await create({ title: "Emoji", endOffset: 1 })).statusCode, 400);
    assert.equal((await create({}, otherBook.id)).statusCode, 404);
    assert.equal((await create({ placements: [foreignGroup.id] })).statusCode, 400);
    assert.equal((await create({ placements: [] })).statusCode, 400);
    const unauthorized = await app.inject({
      method: "POST", url: `/api/books/${book.id}/bookmarks`,
      headers: { cookie: headers(reader.id).cookie }, payload: { sectionId: section.id, offset: 0 },
    });
    assert.equal(unauthorized.statusCode, 400);

    const response = await create({ title: "Emoji", endOffset: 3, placements: ["local", group.id] });
    assert.equal(response.statusCode, 201);
    const named = response.json();
    assert.deepEqual(named.position, { sectionId: section.id, offset: 1 });
    assert.equal(named.endOffset, 3);
    assert.equal((await remove(named.id, other.id)).statusCode, 404);

    const list = (bookId = book.id, cookie?: string) => app.inject({
      url: `/api/books/${bookId}/bookmarks?sectionId=${section.id}`,
      headers: cookie ? { cookie } : {},
    });
    const ownHeaders = headers(reader.id);
    const ownList = await list(book.id, ownHeaders.cookie);
    assert.equal(ownList.statusCode, 200);
    assert.equal(ownList.headers["cache-control"], "no-store");
    assert.deepEqual(ownList.json(), {
      csrfToken: ownHeaders["x-csrf-token"],
      bookmarks: [{ id: named.id, title: "Emoji", offset: 1 }],
      groups: [{ id: group.id, name: "Mine" }],
    });
    const otherList = (await list(book.id, headers(other.id).cookie)).json();
    assert.deepEqual(otherList.bookmarks, []);
    assert.deepEqual(otherList.groups, [{ id: foreignGroup.id, name: "Theirs" }]);
    assert.equal((await list(otherBook.id, headers(reader.id).cookie)).statusCode, 404);
    assert.equal((await list()).statusCode, 401);

    const unnamed = await create({ title: " ", description: "Ignored", endOffset: 3, placements: [group.id] });
    assert.equal(unnamed.statusCode, 201);
    assert.equal(unnamed.json().description, null);
    assert.equal(unnamed.json().endOffset, null);

    await database.pool.query("DELETE FROM group_books WHERE group_id = $1 AND book_id = $2", [group.id, book.id]);
    assert.deepEqual((await database.pool.query("SELECT id FROM bookmarks")).rows, [{ id: named.id }]);
    assert.equal((await remove(named.id)).statusCode, 204);
    assert.equal((await remove(named.id)).statusCode, 204);

    assert.equal((await create({ offset: 4 })).statusCode, 201);
    await database.pool.query("DELETE FROM books WHERE id = $1", [book.id]);
    assert.deepEqual((await database.pool.query("SELECT id FROM bookmarks")).rows, []);
    assert.deepEqual((await database.pool.query("SELECT bookmark_id FROM bookmark_placements")).rows, []);
  } finally {
    await app.close();
    await database.close();
  }
});
