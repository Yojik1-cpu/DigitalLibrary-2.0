import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-metadata-edit-test-secret";

function formBody(
  csrf: string,
  fields: {
    title: string;
    author: string;
    year: string;
    description: string;
    tags: string;
  },
): string {
  return new URLSearchParams({ _csrf: csrf, ...fields }).toString();
}

test(
  "librarians edit supported book metadata with CSRF and validation",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const users = await database.pool.query<{ id: string; role: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('metadata-librarian', 'unused', 'librarian'),
                ('metadata-reader', 'unused', 'reader')
         RETURNING id, role`,
      );
      const librarianId = users.rows.find((user) => user.role === "librarian")?.id;
      const readerId = users.rows.find((user) => user.role === "reader")?.id;
      assert.ok(librarianId);
      assert.ok(readerId);
      const librarianToken = createSessionToken(librarianId, sessionSecret);
      const readerToken = createSessionToken(readerId, sessionSecret);
      const librarianCookie = `dl_session=${librarianToken}`;
      const readerCookie = `dl_session=${readerToken}`;
      const librarianCsrf = csrfTokenForSession(librarianToken, sessionSecret);
      const readerCsrf = csrfTokenForSession(readerToken, sessionSecret);

      const insertedBook = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title, author, year, description, tags)
         VALUES ('Initial <title>', 'A & B', 1998, 'First description', ARRAY['old', 'tag'])
         RETURNING id`,
      );
      const bookId = insertedBook.rows[0].id;

      const guest = await app.inject({
        method: "GET",
        url: `/books/${bookId}/edit`,
      });
      assert.equal(guest.statusCode, 302);
      assert.equal(guest.headers.location, "/login");

      const editor = await app.inject({
        method: "GET",
        url: `/books/${bookId}/edit`,
        headers: { cookie: librarianCookie },
      });
      assert.equal(editor.statusCode, 200);
      assert.match(editor.body, /name="title" value="Initial &lt;title&gt;"/);
      assert.match(editor.body, /name="author" value="A &amp; B"/);
      assert.match(editor.body, /name="year" type="number"[^>]*value="1998"/);
      assert.match(editor.body, /First description/);
      assert.match(editor.body, /old\r?\ntag/);
      assert.match(editor.body, /name="_csrf"/);

      const readerEditor = await app.inject({
        method: "GET",
        url: `/books/${bookId}/edit`,
        headers: { cookie: readerCookie },
      });
      assert.equal(readerEditor.statusCode, 403);
      const invalidId = await app.inject({
        method: "GET",
        url: "/books/9223372036854775808/edit",
        headers: { cookie: librarianCookie },
      });
      assert.equal(invalidId.statusCode, 404);
      const missingBook = await app.inject({
        method: "GET",
        url: "/books/999999/edit",
        headers: { cookie: librarianCookie },
      });
      assert.equal(missingBook.statusCode, 404);

      const changedFields = {
        title: "Edited <book>",
        author: "Ada & Co.",
        year: "2024",
        description: "New <summary> & details",
        tags: "history\n fantasy \n",
      };
      const invalidCsrf = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody("wrong-session-token", changedFields),
      });
      assert.equal(invalidCsrf.statusCode, 400);
      assert.match(invalidCsrf.body, /Форма устарела/);

      const invalidYear = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody(librarianCsrf, {
          ...changedFields,
          title: "<script>alert(1)</script>",
          year: "10000",
        }),
      });
      assert.equal(invalidYear.statusCode, 400);
      assert.match(invalidYear.body, /от 1 до 9999/);
      assert.match(invalidYear.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.doesNotMatch(invalidYear.body, /<script>alert/);

      const partialForm = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({
          _csrf: librarianCsrf,
          title: "Partial update",
        }).toString(),
      });
      assert.equal(partialForm.statusCode, 400);
      assert.match(partialForm.body, /Проверьте заполнение формы/);

      const invalidTitle = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody(librarianCsrf, {
          ...changedFields,
          title: "   ",
        }),
      });
      assert.equal(invalidTitle.statusCode, 400);
      assert.match(invalidTitle.body, /Укажите название книги/);

      const readerUpdate = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody(readerCsrf, changedFields),
      });
      assert.equal(readerUpdate.statusCode, 403);

      const beforeSave = await database.pool.query(
        "SELECT title, author, year, description, tags FROM books WHERE id = $1",
        [bookId],
      );
      assert.deepEqual(beforeSave.rows[0], {
        title: "Initial <title>",
        author: "A & B",
        year: 1998,
        description: "First description",
        tags: ["old", "tag"],
      });

      const saved = await app.inject({
        method: "POST",
        url: `/books/${bookId}/edit`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formBody(librarianCsrf, changedFields),
      });
      assert.equal(saved.statusCode, 303);
      assert.equal(saved.headers.location, `/books/${bookId}?updated=1`);

      const updatedCard = await app.inject({
        method: "GET",
        url: `/books/${bookId}?updated=1`,
        headers: { cookie: librarianCookie },
      });
      assert.equal(updatedCard.statusCode, 200);
      assert.match(updatedCard.body, /Изменения сохранены/);
      assert.match(updatedCard.body, /Редактировать/);
      assert.match(updatedCard.body, /Edited &lt;book&gt;/);
      assert.match(updatedCard.body, /Ada &amp; Co\./);
      assert.match(updatedCard.body, /New &lt;summary&gt; &amp; details/);
      assert.match(updatedCard.body, /history/);
      assert.match(updatedCard.body, /fantasy/);
      assert.doesNotMatch(updatedCard.body, /<script>alert/);

      const readerCard = await app.inject({
        method: "GET",
        url: `/books/${bookId}?updated=1`,
        headers: { cookie: readerCookie },
      });
      assert.equal(readerCard.statusCode, 200);
      assert.doesNotMatch(readerCard.body, /Редактировать/);
      assert.doesNotMatch(readerCard.body, /Изменения сохранены/);

      const afterSave = await database.pool.query(
        "SELECT title, author, year, description, tags FROM books WHERE id = $1",
        [bookId],
      );
      assert.deepEqual(afterSave.rows[0], {
        title: "Edited <book>",
        author: "Ada & Co.",
        year: 2024,
        description: "New <summary> & details",
        tags: ["history", "fantasy"],
      });
      const revision = async () => (await database.pool.query(
        "SELECT revision FROM book_search_index WHERE book_id=$1 AND kind='metadata'", [bookId])).rows[0].revision;
      const first = await revision();
      await database.pool.query("UPDATE books SET tags=ARRAY['fantasy','history','history'],year=2000 WHERE id=$1", [bookId]);
      assert.equal(await revision(), first);
      await database.pool.query("UPDATE books SET title='Изменено' WHERE id=$1", [bookId]);
      assert.equal(Number(await revision()), Number(first) + 1);
      await database.pool.query("UPDATE books SET author='Автор',description='Новая' WHERE id=$1", [bookId]);
      assert.equal(Number(await revision()), Number(first) + 2);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
