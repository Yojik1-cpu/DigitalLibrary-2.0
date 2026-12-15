import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "librarian-requests-test-secret";

function formPayload(csrfToken: string, bookId?: string): string {
  const form = new URLSearchParams({ _csrf: csrfToken });
  if (bookId !== undefined) {
    form.set("book_id", bookId);
  }
  return form.toString();
}

async function requestState(
  database: Pool,
  requestId: string,
): Promise<{ status: string; book_id: string | null } | undefined> {
  const result = await database.query<{
    status: string;
    book_id: string | null;
  }>("SELECT status, book_id FROM requests WHERE id = $1", [requestId]);
  return result.rows[0];
}

test(
  "librarians transition requests, fulfill with catalog books, and cannot bypass role or CSRF checks",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);

      const users = await database.pool.query<{
        id: string;
        login: string;
        role: "reader" | "librarian";
      }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('request-reader', 'unused', 'reader'),
                ('request-librarian', 'unused', 'librarian')
         RETURNING id, login, role`,
      );
      const reader = users.rows.find((user) => user.role === "reader");
      const librarian = users.rows.find((user) => user.role === "librarian");
      assert.ok(reader);
      assert.ok(librarian);

      const insertedRequests = await database.pool.query<{
        id: string;
        message: string;
      }>(
        `INSERT INTO requests (author_id, message)
         VALUES ($1, 'Please add a mystery novel.'),
                ($1, 'Please add a history book.'),
                ($1, 'Please add a poetry book.'),
                ($1, 'Leave this request pending.')
         RETURNING id, message`,
        [reader.id],
      );
      const requestIdFor = (message: string) => {
        const request = insertedRequests.rows.find(
          (row) => row.message === message,
        );
        assert.ok(request);
        return request.id;
      };
      const workId = requestIdFor("Please add a mystery novel.");
      const rejectId = requestIdFor("Please add a history book.");
      const concurrentId = requestIdFor("Please add a poetry book.");

      const books = await database.pool.query<{ id: string; title: string }>(
        `INSERT INTO books (title, author)
         VALUES ('Book <link>', 'Writer <author>'), ('Another book', 'Historian'),
                ('Book <link>', 'Another Writer')
         RETURNING id, title`,
      );
      const [linkedBook, duplicateBook] = books.rows.filter((book) => book.title === "Book <link>");
      const otherBook = books.rows.find((book) => book.title === "Another book");
      assert.ok(linkedBook);
      assert.ok(duplicateBook);
      assert.ok(otherBook);
      const readerToken = createSessionToken(reader.id, sessionSecret);
      const librarianToken = createSessionToken(librarian.id, sessionSecret);
      const readerCsrf = csrfTokenForSession(readerToken, sessionSecret);
      const librarianCsrf = csrfTokenForSession(librarianToken, sessionSecret);
      const readerCookie = `dl_session=${readerToken}`;
      const librarianCookie = `dl_session=${librarianToken}`;

      const readerList = await app.inject({
        method: "GET",
        url: "/requests",
        headers: { cookie: readerCookie },
      });
      assert.equal(readerList.statusCode, 403);

      const pendingList = await app.inject({
        method: "GET",
        url: "/requests",
        headers: { cookie: librarianCookie },
      });
      assert.equal(pendingList.statusCode, 200);
      assert.match(pendingList.body, /Please add a mystery novel\./);
      assert.match(pendingList.body, /Please add a history book\./);
      assert.match(pendingList.body, /Please add a poetry book\./);
      assert.match(pendingList.body, /Leave this request pending\./);
      assert.match(pendingList.body, /Принять в работу/);
      assert.match(pendingList.body, /Отклонить/);
      assert.match(pendingList.body, /href="\/requests\?status=in_progress"/);

      const readerDecision = await app.inject({
        method: "POST",
        url: `/requests/${workId}/accept`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf),
      });
      assert.equal(readerDecision.statusCode, 403);
      assert.equal((await requestState(database.pool, workId))?.status, "pending");

      const missingCsrf = await app.inject({
        method: "POST",
        url: `/requests/${rejectId}/reject`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams().toString(),
      });
      assert.equal(missingCsrf.statusCode, 400);
      assert.equal((await requestState(database.pool, rejectId))?.status, "pending");

      const accepted = await app.inject({
        method: "POST",
        url: `/requests/${workId}/accept`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(accepted.statusCode, 303);
      assert.equal((await requestState(database.pool, workId))?.status, "in_progress");

      const repeatedAccept = await app.inject({
        method: "POST",
        url: `/requests/${workId}/accept`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(repeatedAccept.statusCode, 303);
      assert.equal((await requestState(database.pool, workId))?.status, "in_progress");

      const conflictingDecision = await app.inject({
        method: "POST",
        url: `/requests/${workId}/reject`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(conflictingDecision.statusCode, 409);
      assert.match(conflictingDecision.body, /already in progress/);

      const inProgressList = await app.inject({
        method: "GET",
        url: "/requests?status=in_progress",
        headers: { cookie: librarianCookie },
      });
      assert.equal(inProgressList.statusCode, 200);
      assert.match(inProgressList.body, /Please add a mystery novel\./);
      assert.match(inProgressList.body, /data-status="in_progress">В работе/);
      assert.match(
        inProgressList.body,
        /type="search" name="bookQuery"/,
      );
      assert.match(inProgressList.body, /placeholder="Название или ID запрашиваемой книги"/);
      assert.match(inProgressList.body, /data-book-picker/);
      assert.match(inProgressList.body, /role="listbox" aria-label="Найденные книги" hidden/);
      assert.doesNotMatch(inProgressList.body, /<option value="\d+">/);

      const suggestions = (q: string, cookie?: string) => app.inject({
        url: `/requests/books?${new URLSearchParams({ q })}`,
        headers: cookie ? { cookie } : undefined,
      });
      const firstLetter = await suggestions("L", librarianCookie);
      assert.equal(firstLetter.statusCode, 200);
      assert.deepEqual(firstLetter.json(), [linkedBook, duplicateBook]);
      assert.deepEqual((await suggestions(`#000${linkedBook.id}`, librarianCookie)).json(), [linkedBook]);
      assert.deepEqual((await suggestions(" ", librarianCookie)).json(), []);
      assert.deepEqual((await suggestions("несуществующая книга", librarianCookie)).json(), []);
      assert.equal((await suggestions("L", readerCookie)).statusCode, 403);
      assert.equal((await suggestions("L")).statusCode, 401);

      await database.pool.query(
        "INSERT INTO books (title) SELECT $1::text || ' том ' || n FROM generate_series(1, 13) AS n",
        [linkedBook.id],
      );
      const byId = await suggestions(linkedBook.id, librarianCookie);
      assert.equal(byId.json().length, 12);
      assert.deepEqual(byId.json()[0], linkedBook);
      assert.deepEqual((await suggestions("%", librarianCookie)).json(), []);

      const searchBooks = (bookQuery: string, requestId = workId, cookie = librarianCookie) =>
        app.inject({
          method: "GET",
          url: `/requests?${new URLSearchParams({ status: "in_progress", requestId, bookQuery })}`,
          headers: { cookie },
        });
      const searchByTitle = await searchBooks("  bOoK <lInK>  ");
      assert.equal(searchByTitle.statusCode, 200);
      assert.match(searchByTitle.body, /name="book_id"/);
      assert.match(searchByTitle.body, /Выберите книгу/);
      assert.ok(searchByTitle.body.includes(`<option value="${linkedBook.id}">Book &lt;link&gt; · ID ${linkedBook.id}</option>`));
      assert.ok(searchByTitle.body.includes(`<option value="${duplicateBook.id}">Book &lt;link&gt; · ID ${duplicateBook.id}</option>`));
      assert.doesNotMatch(searchByTitle.body, /Another book/);

      const searchById = await searchBooks(`#000${linkedBook.id}`);
      assert.equal(searchById.statusCode, 200);
      assert.ok(searchById.body.includes(`<option value="${linkedBook.id}">Book &lt;link&gt; · ID ${linkedBook.id}</option>`));
      assert.ok(!searchById.body.includes(`<option value="${duplicateBook.id}">`));
      assert.match(searchById.body, /Отправить ссылку/);

      const noMatches = await searchBooks("несуществующая книга");
      assert.match(noMatches.body, /Книги не найдены/);
      assert.doesNotMatch(noMatches.body, /<option value="\d+">/);

      const readerSearch = await searchBooks(linkedBook.id, workId, readerCookie);
      assert.equal(readerSearch.statusCode, 403);
      const pendingSearch = await searchBooks(linkedBook.id, rejectId);
      assert.doesNotMatch(pendingSearch.body, /<option value="\d+">/);
      assert.deepEqual(await requestState(database.pool, workId), {
        status: "in_progress",
        book_id: null,
      });

      const missingFulfillmentCsrf = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(""),
      });
      assert.equal(missingFulfillmentCsrf.statusCode, 400);

      const invalidBookId = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, "not-a-book"),
      });
      assert.equal(invalidBookId.statusCode, 400);

      const zeroBookId = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, "0"),
      });
      assert.equal(zeroBookId.statusCode, 400);

      const overflowBookId = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, "9223372036854775808"),
      });
      assert.equal(overflowBookId.statusCode, 400);

      const nonexistentBook = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, "999999"),
      });
      assert.equal(nonexistentBook.statusCode, 404);
      assert.equal((await requestState(database.pool, workId))?.status, "in_progress");

      const readerFulfillment = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf, linkedBook.id),
      });
      assert.equal(readerFulfillment.statusCode, 403);
      assert.equal((await requestState(database.pool, workId))?.status, "in_progress");

      const fulfilled = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, `000${linkedBook.id}`),
      });
      assert.equal(fulfilled.statusCode, 303);
      assert.equal(fulfilled.headers.location, "/requests?status=closed");
      assert.deepEqual(await requestState(database.pool, workId), {
        status: "fulfilled",
        book_id: linkedBook.id,
      });

      const repeatedFulfillment = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, linkedBook.id),
      });
      assert.equal(repeatedFulfillment.statusCode, 303);

      const changedFulfillment = await app.inject({
        method: "POST",
        url: `/requests/${workId}/fulfill`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf, otherBook.id),
      });
      assert.equal(changedFulfillment.statusCode, 409);
      assert.deepEqual(await requestState(database.pool, workId), {
        status: "fulfilled",
        book_id: linkedBook.id,
      });

      const rejected = await app.inject({
        method: "POST",
        url: `/requests/${rejectId}/reject`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(rejected.statusCode, 303);
      assert.equal((await requestState(database.pool, rejectId))?.status, "rejected");

      const concurrentDecisions = await Promise.all([
        app.inject({
          method: "POST",
          url: `/requests/${concurrentId}/accept`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: formPayload(librarianCsrf),
        }),
        app.inject({
          method: "POST",
          url: `/requests/${concurrentId}/reject`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: formPayload(librarianCsrf),
        }),
      ]);
      assert.deepEqual(
        concurrentDecisions.map((response) => response.statusCode).sort(),
        [303, 409],
      );
      const concurrentState = await requestState(database.pool, concurrentId);
      assert.ok(
        concurrentState?.status === "in_progress" ||
          concurrentState?.status === "rejected",
      );
      const conflict = concurrentDecisions.find(
        (response) => response.statusCode === 409,
      );
      assert.ok(conflict);

      const remainingPending = await app.inject({
        method: "GET",
        url: "/requests",
        headers: { cookie: librarianCookie },
      });
      assert.equal(remainingPending.statusCode, 200);
      assert.match(remainingPending.body, /Leave this request pending\./);
      assert.doesNotMatch(remainingPending.body, /Please add a mystery novel\./);

      const closedList = await app.inject({
        method: "GET",
        url: "/requests?status=closed",
        headers: { cookie: librarianCookie },
      });
      assert.equal(closedList.statusCode, 200);
      assert.match(closedList.body, /Please add a mystery novel\./);
      assert.match(closedList.body, /data-status="fulfilled">Выполнена/);
      assert.match(closedList.body, /href="\/books\/\d+">Book &lt;link&gt;/);
      assert.match(closedList.body, /Please add a history book\./);
      assert.match(closedList.body, /data-status="rejected">Отклонена/);
      assert.doesNotMatch(closedList.body, /Leave this request pending\./);

      const authorList = await app.inject({
        method: "GET",
        url: "/my-requests",
        headers: { cookie: readerCookie },
      });
      assert.equal(authorList.statusCode, 200);
      assert.match(authorList.body, /Please add a mystery novel\./);
      assert.match(authorList.body, /data-status="fulfilled">Выполнена/);
      assert.match(authorList.body, /href="\/books\/\d+">Открыть книгу «Book &lt;link&gt;»/);
      assert.match(authorList.body, /Please add a history book\./);
      assert.match(authorList.body, /data-status="rejected">Отклонена/);
      assert.match(authorList.body, /Please add a poetry book\./);
      assert.match(authorList.body, /data-status="in_progress">В работе|data-status="rejected">Отклонена/);
      assert.match(authorList.body, /Leave this request pending\./);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
