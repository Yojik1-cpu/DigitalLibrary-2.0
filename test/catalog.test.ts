import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "catalog-test-secret";

function bookIds(html: string): string[] {
  return [...html.matchAll(/<a class="book-title" href="\/books\/(\d+)"/g)].map(
    (match) => match[1],
  );
}

test(
  "catalog sorts stably for a signed-in reader and sends a guest to login",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const guest = await app.inject({ method: "GET", url: "/" });
      assert.equal(guest.statusCode, 302);
      assert.equal(guest.headers.location, "/login");
      const login = await app.inject({ method: "GET", url: "/login" });
      assert.equal(login.statusCode, 200);
      assert.match(login.body, /Войти в библиотеку/);
      const forged = await app.inject({
        method: "GET",
        url: "/",
        headers: { cookie: "dl_session=not-a-valid-signature" },
      });
      assert.equal(forged.statusCode, 302);
      assert.equal(forged.headers.location, "/login");

      const user = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('reader', 'unused', 'reader')
         RETURNING id`,
      );
      const cookie = `dl_session=${createSessionToken(user.rows[0].id, sessionSecret)}`;
      const empty = await app.inject({
        method: "GET",
        url: "/",
        headers: { cookie },
      });
      assert.equal(empty.statusCode, 200);
      assert.match(empty.body, /В каталоге пока нет книг/);
      assert.equal(bookIds(empty.body).length, 0);
      assert.doesNotMatch(empty.body, /data-group-picker-book=/);

      const inserted = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title, author, year, open_count)
         VALUES
           ('Zebra', NULL, NULL, 2),
           ('Apple', 'Tom & Jerry', 1999, 2),
           ('Apple', NULL, NULL, 2),
           ('Mango', 'Author', 2001, 5)
         RETURNING id`,
      );
      const [zebraId, firstAppleId, secondAppleId, mangoId] = inserted.rows.map(
        (row) => row.id,
      );
      const before = await database.pool.query(
        "SELECT id, open_count FROM books ORDER BY id",
      );

      const alphabetical = await app.inject({
        method: "GET",
        url: "/?sort=alphabetical",
        headers: { cookie },
      });
      const alphabeticalAgain = await app.inject({
        method: "GET",
        url: "/",
        headers: { cookie },
      });
      const legacySort = await app.inject({
        method: "GET",
        url: "/?sort=popularity",
        headers: { cookie },
      });


      const byTitle = [firstAppleId, secondAppleId, mangoId, zebraId];
      assert.deepEqual(bookIds(alphabetical.body), byTitle);
      assert.deepEqual(bookIds(alphabeticalAgain.body), byTitle);
      assert.deepEqual(bookIds(legacySort.body), byTitle);
      assert.doesNotMatch(legacySort.body, /Популярные|sort=popularity/);
      assert.match(
        alphabetical.body,
        new RegExp(`<a class="book-title" href="/books/${zebraId}">Zebra</a>`),
      );
      assert.match(
        alphabetical.body,
        new RegExp(
          `<a class="book-cover cover-\\d+" href="/books/${zebraId}" aria-label="Открыть карточку книги: Zebra">`,
        ),
      );
      const coverLinks = [
        ...alphabetical.body.matchAll(
          /<a class="book-cover[^>]*>[\s\S]*?<\/a>/g,
        ),
      ];
      assert.equal(coverLinks.length, 4);
      assert.doesNotMatch(alphabetical.body, /data-group-picker-book=/);
      assert.doesNotMatch(alphabetical.body, /group-picker-dialog/);
      assert.ok(
        coverLinks.every(([link]) => {
          const contents = link.slice(link.indexOf(">") + 1, link.lastIndexOf("</a>"));
          return !/<(?:a|button|form)\b/i.test(contents);
        }),
      );
      assert.doesNotMatch(alphabetical.body, /class="empty-state"/);
      assert.match(alphabetical.body, /Tom &amp; Jerry/);
      assert.doesNotMatch(alphabetical.body, /Tom & Jerry/);
      assert.match(alphabetical.body, /1999/);

      const escaped = await app.inject({
        url: "/?q=" + encodeURIComponent('Apple"><script>'),
        headers: { cookie },
      });
      assert.match(escaped.body, /Apple&quot;&gt;&lt;script&gt;/);
      assert.doesNotMatch(escaped.body, /Apple"><script>/);
      assert.match(escaped.body, /По релевантности/);
      assert.match(escaped.body, /data-book-modal/);

      const unknownSort = await app.inject({
        method: "GET",
        url: "/?sort=nope",
        headers: { cookie },
      });
      assert.deepEqual(bookIds(unknownSort.body), byTitle);

      const librarian = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('librarian', 'unused', 'librarian')
         RETURNING id`,
      );
      const librarianCatalog = await app.inject({
        method: "GET",
        url: "/?sort=alphabetical",
        headers: {
          cookie: `dl_session=${createSessionToken(librarian.rows[0].id, sessionSecret)}`,
        },
      });
      assert.equal(librarianCatalog.statusCode, 200);
      assert.deepEqual(bookIds(librarianCatalog.body), byTitle);
      assert.doesNotMatch(librarianCatalog.body, /data-group-picker-book=/);

      const after = await database.pool.query(
        "SELECT id, open_count FROM books ORDER BY id",
      );
      assert.deepEqual(after.rows, before.rows);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
