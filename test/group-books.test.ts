import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "group-books-test-secret";

type User = { id: string; login: string; role: "reader" | "librarian" };

function formPayload(csrf: string): string {
  return new URLSearchParams({ _csrf: csrf }).toString();
}

test(
  "group picker reports membership and desired-state add/remove are idempotent and owner-only",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const users = await database.pool.query<User>(
        `INSERT INTO users (login, password_hash, role)
         VALUES
           ('picker-reader-one', 'unused', 'reader'),
           ('picker-reader-two', 'unused', 'reader'),
           ('picker-librarian', 'unused', 'librarian')
         RETURNING id, login, role`,
      );
      const owner = users.rows.find((user) => user.login === "picker-reader-one");
      const other = users.rows.find((user) => user.login === "picker-reader-two");
      const librarian = users.rows.find((user) => user.role === "librarian");
      assert.ok(owner);
      assert.ok(other);
      assert.ok(librarian);

      const book = await database.pool.query<{ id: string }>(
        "INSERT INTO books (title) VALUES ('Membership test book') RETURNING id",
      );
      await database.pool.query(`CREATE TABLE bookmarks (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE
      )`);
      const bookmark = await database.pool.query<{ id: string }>(
        "INSERT INTO bookmarks (book_id) VALUES ($1) RETURNING id",
        [book.rows[0].id],
      );
      const group = await database.pool.query<{ id: string }>(
        `INSERT INTO groups (owner_id, name)
         VALUES ($1, 'Existing group')
         RETURNING id`,
        [owner.id],
      );

      const ownerToken = createSessionToken(owner.id, sessionSecret);
      const otherToken = createSessionToken(other.id, sessionSecret);
      const librarianToken = createSessionToken(librarian.id, sessionSecret);
      const ownerCookie = `dl_session=${ownerToken}`;
      const ownerCsrf = csrfTokenForSession(ownerToken, sessionSecret);
      const otherCsrf = csrfTokenForSession(otherToken, sessionSecret);
      const librarianCsrf = csrfTokenForSession(librarianToken, sessionSecret);

      const picker = await app.inject({
        method: "GET",
        url: `/my-groups/picker/${book.rows[0].id}`,
        headers: { cookie: ownerCookie },
      });
      assert.equal(picker.statusCode, 200);
      assert.match(picker.body, /Existing group/);
      assert.match(picker.body, /aria-pressed="false"/);
      assert.match(picker.body, /Книги пока нет/);
      assert.doesNotMatch(picker.body, /Создать группу с этой книгой/);

      const add = (cookie: string, csrf: string, accept = "application/json") =>
        app.inject({
          method: "POST",
          url: `/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/add`,
          headers: {
            cookie,
            "x-csrf-token": csrf,
            accept,
          },
        });
      const firstAdd = await add(ownerCookie, ownerCsrf);
      assert.equal(firstAdd.statusCode, 200);
      assert.deepEqual(firstAdd.json(), {
        groupId: group.rows[0].id,
        bookId: book.rows[0].id,
        member: true,
      });
      const repeatedAdd = await add(ownerCookie, ownerCsrf);
      assert.equal(repeatedAdd.statusCode, 200);
      assert.equal(repeatedAdd.json().member, true);

      const memberPicker = await app.inject({
        method: "GET",
        url: `/my-groups/picker/${book.rows[0].id}`,
        headers: { cookie: ownerCookie },
      });
      assert.equal(memberPicker.statusCode, 200);
      assert.match(memberPicker.body, /aria-pressed="true"/);
      assert.match(memberPicker.body, /✓ Книга в группе/);

      const missingCsrf = await app.inject({
        method: "POST",
        url: `/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/remove`,
        headers: { cookie: ownerCookie, accept: "application/json" },
      });
      assert.equal(missingCsrf.statusCode, 400);
      const foreignAdd = await add(`dl_session=${otherToken}`, otherCsrf);
      assert.equal(foreignAdd.statusCode, 403);
      const librarianAdd = await add(
        `dl_session=${librarianToken}`,
        librarianCsrf,
      );
      assert.equal(librarianAdd.statusCode, 403);
      const anonymousAdd = await app.inject({
        method: "POST",
        url: `/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/add`,
        headers: { accept: "application/json", "x-csrf-token": ownerCsrf },
      });
      assert.equal(anonymousAdd.statusCode, 401);

      const groupPage = await app.inject({
        method: "GET",
        url: `/my-groups/${group.rows[0].id}`,
        headers: { cookie: ownerCookie },
      });
      assert.equal(groupPage.statusCode, 200);
      assert.match(groupPage.body, /Membership test book/);
      assert.match(
        groupPage.body,
        new RegExp(
          `action="/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/remove"`,
        ),
      );

      const remove = (accept = "application/json") =>
        app.inject({
          method: "POST",
          url: `/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/remove`,
          headers: {
            cookie: ownerCookie,
            "x-csrf-token": ownerCsrf,
            accept,
            ...(accept === "application/json"
              ? {}
              : { "content-type": "application/x-www-form-urlencoded" }),
          },
          payload:
            accept === "application/json" ? undefined : formPayload(ownerCsrf),
        });
      const removed = await remove();
      assert.equal(removed.statusCode, 200);
      assert.equal(removed.json().member, false);
      const repeatedRemove = await remove();
      assert.equal(repeatedRemove.statusCode, 200);
      assert.equal(repeatedRemove.json().member, false);

      const formRemove = await remove("text/html");
      assert.equal(formRemove.statusCode, 303);
      assert.equal(formRemove.headers.location, `/my-groups/${group.rows[0].id}`);
      assert.equal(
        (
          await database.pool.query(
            "SELECT book_id FROM group_books WHERE group_id = $1 AND book_id = $2",
            [group.rows[0].id, book.rows[0].id],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await database.pool.query("SELECT id FROM books WHERE id = $1", [
            book.rows[0].id,
          ])
        ).rowCount,
        1,
      );
      assert.deepEqual(
        (
          await database.pool.query("SELECT id, book_id FROM bookmarks")
        ).rows,
        [{ id: bookmark.rows[0].id, book_id: book.rows[0].id }],
      );

      const foreignRemove = await app.inject({
        method: "POST",
        url: `/my-groups/${group.rows[0].id}/books/${book.rows[0].id}/remove`,
        headers: {
          cookie: `dl_session=${otherToken}`,
          "x-csrf-token": otherCsrf,
          accept: "application/json",
        },
      });
      assert.equal(foreignRemove.statusCode, 403);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
