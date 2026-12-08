import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "personal-groups-test-secret";

type User = {
  id: string;
  login: string;
  role: "reader" | "librarian";
};

function formPayload(csrf: string, values: Record<string, string>): string {
  return new URLSearchParams({ _csrf: csrf, ...values }).toString();
}

test(
  "personal groups enforce reader ownership, CSRF, validation, edit, and safe deletion",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const users = await database.pool.query<User>(
        `INSERT INTO users (login, password_hash, role)
         VALUES
           ('groups-reader-one', 'unused', 'reader'),
           ('groups-reader-two', 'unused', 'reader'),
           ('groups-librarian', 'unused', 'librarian')
         RETURNING id, login, role`,
      );
      const reader = users.rows.find((user) => user.login === "groups-reader-one");
      const otherReader = users.rows.find((user) => user.login === "groups-reader-two");
      const librarian = users.rows.find((user) => user.role === "librarian");
      assert.ok(reader);
      assert.ok(otherReader);
      assert.ok(librarian);

      const readerToken = createSessionToken(reader.id, sessionSecret);
      const otherToken = createSessionToken(otherReader.id, sessionSecret);
      const librarianToken = createSessionToken(librarian.id, sessionSecret);
      const readerCookie = `dl_session=${readerToken}`;
      const readerCsrf = csrfTokenForSession(readerToken, sessionSecret);
      const otherCsrf = csrfTokenForSession(otherToken, sessionSecret);
      const librarianCsrf = csrfTokenForSession(librarianToken, sessionSecret);

      const anonymousPage = await app.inject({
        method: "GET",
        url: "/my-groups",
      });
      assert.equal(anonymousPage.statusCode, 302);
      assert.equal(anonymousPage.headers.location, "/login");
      const anonymousCreate = await app.inject({
        method: "POST",
        url: "/my-groups",
      });
      assert.equal(anonymousCreate.statusCode, 401);

      const librarianPage = await app.inject({
        method: "GET",
        url: "/my-groups",
        headers: { cookie: `dl_session=${librarianToken}` },
      });
      assert.equal(librarianPage.statusCode, 403);
      const librarianCreate = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: `dl_session=${librarianToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, {
          name: "Not a reader group",
          description: "",
        }),
      });
      assert.equal(librarianCreate.statusCode, 403);

      const list = await app.inject({
        method: "GET",
        url: "/my-groups",
        headers: { cookie: readerCookie },
      });
      assert.equal(list.statusCode, 200);
      assert.match(list.body, /Мои группы/);
      assert.match(list.body, /У вас пока нет групп/);
      assert.match(list.body, /aria-current="page">Мои группы/);
      assert.match(list.body, /action="\/my-groups"/);
      assert.match(list.body, /name="_csrf"/);

      const noCsrf = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({
          name: "No token",
          description: "",
        }).toString(),
      });
      assert.equal(noCsrf.statusCode, 400);

      const invalidName = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, { name: " \t ", description: "" }),
      });
      assert.equal(invalidName.statusCode, 400);
      assert.match(invalidName.body, /Укажите название группы/);

      const invalidLength = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, {
          name: "x".repeat(101),
          description: "",
        }),
      });
      assert.equal(invalidLength.statusCode, 400);
      assert.match(invalidLength.body, /не длиннее 100 символов/);

      const invalidDescription = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, {
          name: "Description too long",
          description: "x".repeat(1001),
        }),
      });
      assert.equal(invalidDescription.statusCode, 400);
      assert.match(invalidDescription.body, /Описание должно быть не длиннее/);

      const created = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, {
          name: "<script>alert(1)</script>",
          description: "A private group",
        }),
      });
      assert.equal(created.statusCode, 303);
      const groupId = created.headers.location?.split("/").at(-1);
      assert.ok(groupId);

      const otherList = await app.inject({
        method: "GET",
        url: "/my-groups",
        headers: { cookie: `dl_session=${otherToken}` },
      });
      assert.equal(otherList.statusCode, 200);
      assert.doesNotMatch(otherList.body, /alert\(1\)/);
      const group = await database.pool.query<{ id: string }>(
        "SELECT id FROM groups WHERE owner_id = $1",
        [reader.id],
      );
      assert.equal(group.rows.length, 1);
      const book = await database.pool.query<{ id: string }>(
        "INSERT INTO books (title) VALUES ('A book that must survive') RETURNING id",
      );
      await database.pool.query(`CREATE TABLE bookmarks (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        book_id BIGINT NOT NULL REFERENCES books (id) ON DELETE CASCADE
      )`);
      const bookmark = await database.pool.query<{ id: string }>(
        "INSERT INTO bookmarks (book_id) VALUES ($1) RETURNING id",
        [book.rows[0].id],
      );
      await database.pool.query(
        "INSERT INTO group_books (group_id, book_id) VALUES ($1, $2)",
        [groupId, book.rows[0].id],
      );

      const detail = await app.inject({
        method: "GET",
        url: `/my-groups/${groupId}`,
        headers: { cookie: readerCookie },
      });
      assert.equal(detail.statusCode, 200);
      assert.match(detail.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.doesNotMatch(detail.body, /<script>alert/);
      assert.match(detail.body, /A book that must survive/);
      assert.match(detail.body, /data-confirm="Удалить группу\?/);
      assert.match(detail.body, /Убрать из группы/);

      const foreignDetail = await app.inject({
        method: "GET",
        url: `/my-groups/${groupId}`,
        headers: { cookie: `dl_session=${otherToken}` },
      });
      assert.equal(foreignDetail.statusCode, 403);
      const foreignEdit = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/edit`,
        headers: {
          cookie: `dl_session=${otherToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(otherCsrf, {
          name: "Hijacked",
          description: "",
        }),
      });
      assert.equal(foreignEdit.statusCode, 403);
      const foreignDelete = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/delete`,
        headers: {
          cookie: `dl_session=${otherToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(otherCsrf, {}),
      });
      assert.equal(foreignDelete.statusCode, 403);

      const badEditCsrf = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/edit`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload("invalid", {
          name: "Changed",
          description: "",
        }),
      });
      assert.equal(badEditCsrf.statusCode, 400);

      const editPage = await app.inject({
        method: "GET",
        url: `/my-groups/${groupId}/edit`,
        headers: { cookie: readerCookie },
      });
      assert.equal(editPage.statusCode, 200);
      assert.match(editPage.body, /action="\/my-groups\/\d+\/edit"/);
      const edited = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/edit`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, {
          name: "Renamed group",
          description: "Updated only its details",
        }),
      });
      assert.equal(edited.statusCode, 303);
      const membershipAfterEdit = await database.pool.query<{ book_id: string }>(
        "SELECT book_id FROM group_books WHERE group_id = $1",
        [groupId],
      );
      assert.deepEqual(membershipAfterEdit.rows, [{ book_id: book.rows[0].id }]);

      const badDeleteCsrf = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/delete`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload("invalid", {}),
      });
      assert.equal(badDeleteCsrf.statusCode, 400);
      const deleted = await app.inject({
        method: "POST",
        url: `/my-groups/${groupId}/delete`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, {}),
      });
      assert.equal(deleted.statusCode, 303);
      assert.equal(deleted.headers.location, "/my-groups");
      assert.equal(
        (
          await database.pool.query(
            "SELECT id FROM groups WHERE id = $1",
            [groupId],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await database.pool.query(
            "SELECT book_id FROM group_books WHERE group_id = $1",
            [groupId],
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
      const missing = await app.inject({
        method: "GET",
        url: "/my-groups/9223372036854775808",
        headers: { cookie: readerCookie },
      });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
      await database.close();
    }
  },
);

test(
  "first group created from a book card atomically includes only that book under concurrency",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const reader = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('groups-concurrent-reader', 'unused', 'reader')
         RETURNING id`,
      );
      const librarian = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('groups-card-librarian', 'unused', 'librarian')
         RETURNING id`,
      );
      const atomicReader = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('groups-atomic-reader', 'unused', 'reader')
         RETURNING id`,
      );
      const books = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title)
         VALUES ('First candidate'), ('Second candidate')
         RETURNING id`,
      );
      assert.equal(books.rows.length, 2);
      const token = createSessionToken(reader.rows[0].id, sessionSecret);
      const cookie = `dl_session=${token}`;
      const csrf = csrfTokenForSession(token, sessionSecret);

      const card = await app.inject({
        method: "GET",
        url: `/books/${books.rows[0].id}`,
        headers: { cookie },
      });
      assert.equal(card.statusCode, 200);
      assert.match(card.body, /data-group-picker-book/);
      assert.match(
        card.body,
        /<div class="book-card-actions">[\s\S]*href="\/">Вернуться в каталог<\/a>[\s\S]*data-group-picker-book/,
      );
      assert.doesNotMatch(card.body, /class="first-group-panel"/);
      const emptyPicker = await app.inject({
        method: "GET",
        url: `/my-groups/picker/${books.rows[0].id}`,
        headers: { cookie },
      });
      assert.equal(emptyPicker.statusCode, 200);
      assert.match(emptyPicker.body, /aria-labelledby="group-picker-title"/);
      assert.match(emptyPicker.body, /Создать группу с этой книгой/);
      const librarianCard = await app.inject({
        method: "GET",
        url: `/books/${books.rows[0].id}`,
        headers: {
          cookie: `dl_session=${createSessionToken(
            librarian.rows[0].id,
            sessionSecret,
          )}`,
        },
      });
      assert.equal(librarianCard.statusCode, 200);
      assert.doesNotMatch(librarianCard.body, /my-groups\/from-book/);

      const atomicToken = createSessionToken(
        atomicReader.rows[0].id,
        sessionSecret,
      );
      const atomicCsrf = csrfTokenForSession(atomicToken, sessionSecret);
      await database.pool.query(`
        CREATE FUNCTION reject_group_book_insert() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'simulated membership failure';
        END;
        $$;
        CREATE TRIGGER reject_group_book_insert
        BEFORE INSERT ON group_books
        FOR EACH ROW EXECUTE FUNCTION reject_group_book_insert();
      `);
      const failedAtomicCreate = await app.inject({
        method: "POST",
        url: "/my-groups/from-book",
        headers: {
          cookie: `dl_session=${atomicToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(atomicCsrf, {
          book_id: books.rows[0].id,
          name: "Must roll back",
          description: "",
        }),
      });
      assert.equal(failedAtomicCreate.statusCode, 500);
      assert.equal(
        (
          await database.pool.query(
            "SELECT id FROM groups WHERE owner_id = $1",
            [atomicReader.rows[0].id],
          )
        ).rowCount,
        0,
      );
      await database.pool.query(
        "DROP TRIGGER reject_group_book_insert ON group_books",
      );
      await database.pool.query("DROP FUNCTION reject_group_book_insert()");

      const createFromBook = (bookId: string, name: string) =>
        app.inject({
          method: "POST",
          url: "/my-groups/from-book",
          headers: {
            cookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: formPayload(csrf, {
            book_id: bookId,
            name,
            description: "",
          }),
        });
      const responses = await Promise.all([
        createFromBook(books.rows[0].id, "First from card"),
        createFromBook(books.rows[1].id, "Racing from card"),
      ]);
      assert.deepEqual(
        responses.map((response) => response.statusCode),
        [303, 303],
      );
      const groups = await database.pool.query<{ id: string; name: string }>(
        "SELECT id, name FROM groups WHERE owner_id = $1",
        [reader.rows[0].id],
      );
      assert.equal(groups.rows.length, 1);
      const memberships = await database.pool.query<{ book_id: string }>(
        "SELECT book_id FROM group_books WHERE group_id = $1",
        [groups.rows[0].id],
      );
      assert.equal(memberships.rows.length, 1);
      assert.ok(books.rows.some((book) => book.id === memberships.rows[0].book_id));

      const repeat = await createFromBook(books.rows[1].id, "Duplicate retry");
      assert.equal(repeat.statusCode, 303);
      assert.equal(repeat.headers.location, `/books/${books.rows[1].id}?groupUpdated=1`);
      assert.equal(
        (
          await database.pool.query(
            "SELECT id FROM groups WHERE owner_id = $1",
            [reader.rows[0].id],
          )
        ).rowCount,
        1,
      );
      assert.equal(
        (
          await database.pool.query(
            "SELECT book_id FROM group_books WHERE group_id = $1",
            [groups.rows[0].id],
          )
        ).rowCount,
        1,
      );

      const ordinaryCreate = await app.inject({
        method: "POST",
        url: "/my-groups",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(csrf, {
          name: "Empty group",
          description: "",
        }),
      });
      assert.equal(ordinaryCreate.statusCode, 303);
      const emptyGroupId = ordinaryCreate.headers.location?.split("/").at(-1);
      assert.ok(emptyGroupId);
      assert.equal(
        (
          await database.pool.query(
            "SELECT book_id FROM group_books WHERE group_id = $1",
            [emptyGroupId],
          )
        ).rowCount,
        0,
      );
      const cardAfterFirstGroup = await app.inject({
        method: "GET",
        url: `/books/${books.rows[0].id}`,
        headers: { cookie },
      });
      assert.equal(cardAfterFirstGroup.statusCode, 200);
      assert.match(cardAfterFirstGroup.body, /data-group-picker-book/);
      assert.doesNotMatch(cardAfterFirstGroup.body, /class="first-group-panel"/);
      const existingPicker = await app.inject({
        method: "GET",
        url: `/my-groups/picker/${books.rows[0].id}`,
        headers: { cookie },
      });
      assert.equal(existingPicker.statusCode, 200);
      assert.doesNotMatch(existingPicker.body, /Создать группу с этой книгой/);
      assert.match(existingPicker.body, /data-group-membership-action/);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
