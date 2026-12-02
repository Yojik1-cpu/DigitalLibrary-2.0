import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "reader-requests-test-secret";

function formPayload(csrfToken: string, message: string): string {
  return new URLSearchParams({ _csrf: csrfToken, message }).toString();
}

async function requestCount(database: Pool, authorId: string): Promise<string> {
  const result = await database.query<{ count: string }>(
    "SELECT count(*) AS count FROM requests WHERE author_id = $1",
    [authorId],
  );
  return result.rows[0].count;
}

test(
  "readers create requests and see only their own requests in every status",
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
         VALUES
           ('reader-one', 'unused', 'reader'),
           ('reader-two', 'unused', 'reader'),
           ('librarian', 'unused', 'librarian')
         RETURNING id, login, role`,
      );
      const readerOne = users.rows.find(
        (user) => user.login === "reader-one",
      );
      const readerTwo = users.rows.find(
        (user) => user.login === "reader-two",
      );
      const librarian = users.rows.find((user) => user.role === "librarian");
      assert.ok(readerOne);
      assert.ok(readerTwo);
      assert.ok(librarian);

      await database.pool.query(
        "INSERT INTO books (title) VALUES ('Untouched book')",
      );
      const booksBefore = await database.pool.query(
        "SELECT * FROM books ORDER BY id",
      );
      const readerOneToken = createSessionToken(readerOne.id, sessionSecret);
      const readerTwoToken = createSessionToken(readerTwo.id, sessionSecret);
      const librarianToken = createSessionToken(librarian.id, sessionSecret);
      const readerOneCsrf = csrfTokenForSession(readerOneToken, sessionSecret);
      const readerTwoCsrf = csrfTokenForSession(readerTwoToken, sessionSecret);

      const emptyList = await app.inject({
        method: "GET",
        url: "/my-requests",
        headers: { cookie: `dl_session=${readerOneToken}` },
      });
      assert.equal(emptyList.statusCode, 200);
      assert.match(emptyList.body, /Вы ещё не отправляли заявки/);

      const whitespace = await app.inject({
        method: "POST",
        url: "/my-requests",
        headers: {
          cookie: `dl_session=${readerOneToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerOneCsrf, " \t\n "),
      });
      assert.equal(whitespace.statusCode, 400);
      assert.equal(await requestCount(database.pool, readerOne.id), "0");

      const firstRequest = await app.inject({
        method: "POST",
        url: "/my-requests",
        headers: {
          cookie: `dl_session=${readerOneToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerOneCsrf, "  Please add a mystery novel.  "),
      });
      assert.equal(firstRequest.statusCode, 303);
      assert.equal(firstRequest.headers.location, "/my-requests");

      const secondRequest = await app.inject({
        method: "POST",
        url: "/my-requests",
        headers: {
          cookie: `dl_session=${readerOneToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerOneCsrf, "Please add a history book."),
      });
      assert.equal(secondRequest.statusCode, 303);

      const otherUserRequest = await app.inject({
        method: "POST",
        url: "/my-requests",
        headers: {
          cookie: `dl_session=${readerTwoToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerTwoCsrf, "A request from another reader."),
      });
      assert.equal(otherUserRequest.statusCode, 303);

      await database.pool.query(
        `UPDATE requests
         SET status = CASE message
           WHEN 'Please add a mystery novel.' THEN 'in_progress'
           WHEN 'Please add a history book.' THEN 'rejected'
           ELSE status
         END`,
      );

      const readerOneList = await app.inject({
        method: "GET",
        url: "/my-requests",
        headers: { cookie: `dl_session=${readerOneToken}` },
      });
      assert.equal(readerOneList.statusCode, 200);
      assert.match(readerOneList.body, /Please add a mystery novel\./);
      assert.match(readerOneList.body, /Please add a history book\./);
      assert.match(readerOneList.body, /data-status="in_progress">В работе/);
      assert.match(readerOneList.body, /data-status="rejected">Отклонена/);
      assert.doesNotMatch(readerOneList.body, /A request from another reader\./);

      const readerTwoList = await app.inject({
        method: "GET",
        url: "/my-requests",
        headers: { cookie: `dl_session=${readerTwoToken}` },
      });
      assert.equal(readerTwoList.statusCode, 200);
      assert.match(readerTwoList.body, /A request from another reader\./);
      assert.doesNotMatch(readerTwoList.body, /Please add a mystery novel\./);
      assert.match(readerTwoList.body, /pending/);

      const librarianWrite = await app.inject({
        method: "POST",
        url: "/my-requests",
        headers: {
          cookie: `dl_session=${librarianToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(
          csrfTokenForSession(librarianToken, sessionSecret),
          "Not a reader request.",
        ),
      });
      assert.equal(librarianWrite.statusCode, 403);
      assert.deepEqual(await requestCount(database.pool, readerOne.id), "2");

      const booksAfter = await database.pool.query("SELECT * FROM books ORDER BY id");
      assert.deepEqual(booksAfter.rows, booksBefore.rows);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
