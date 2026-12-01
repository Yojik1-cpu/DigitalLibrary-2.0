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

function formPayload(csrfToken: string): string {
  return new URLSearchParams({ _csrf: csrfToken }).toString();
}

async function requestStatus(
  database: Pool,
  requestId: string,
): Promise<string | undefined> {
  const result = await database.query<{ status: string }>(
    "SELECT status FROM requests WHERE id = $1",
    [requestId],
  );
  return result.rows[0]?.status;
}

test(
  "librarians resolve only pending requests and concurrent decisions keep one status",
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
      const acceptId = requestIdFor("Please add a mystery novel.");
      const rejectId = requestIdFor("Please add a history book.");
      const concurrentId = requestIdFor("Please add a poetry book.");

      await database.pool.query(
        "INSERT INTO books (title) VALUES ('Existing book')",
      );
      const booksBefore = await database.pool.query(
        "SELECT id, title FROM books ORDER BY id",
      );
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
      assert.match(pendingList.body, /Одобрить/);
      assert.match(pendingList.body, /Отклонить/);

      const readerDecision = await app.inject({
        method: "POST",
        url: `/requests/${acceptId}/accept`,
        headers: {
          cookie: readerCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(readerCsrf),
      });
      assert.equal(readerDecision.statusCode, 403);
      assert.equal(await requestStatus(database.pool, acceptId), "pending");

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
      assert.equal(await requestStatus(database.pool, rejectId), "pending");

      const accepted = await app.inject({
        method: "POST",
        url: `/requests/${acceptId}/accept`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(accepted.statusCode, 303);
      assert.equal(await requestStatus(database.pool, acceptId), "accepted");

      const repeatedAccept = await app.inject({
        method: "POST",
        url: `/requests/${acceptId}/accept`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(repeatedAccept.statusCode, 303);
      assert.equal(await requestStatus(database.pool, acceptId), "accepted");

      const conflictingDecision = await app.inject({
        method: "POST",
        url: `/requests/${acceptId}/reject`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: formPayload(librarianCsrf),
      });
      assert.equal(conflictingDecision.statusCode, 409);
      assert.match(conflictingDecision.body, /already been accepted/);
      assert.equal(await requestStatus(database.pool, acceptId), "accepted");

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
      assert.equal(await requestStatus(database.pool, rejectId), "rejected");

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
      const concurrentStatus = await requestStatus(database.pool, concurrentId);
      assert.ok(concurrentStatus === "accepted" || concurrentStatus === "rejected");
      const conflict = concurrentDecisions.find(
        (response) => response.statusCode === 409,
      );
      assert.ok(conflict);
      assert.match(conflict.body, new RegExp(`already been ${concurrentStatus}`));

      const remainingList = await app.inject({
        method: "GET",
        url: "/requests",
        headers: { cookie: librarianCookie },
      });
      assert.equal(remainingList.statusCode, 200);
      assert.match(remainingList.body, /Leave this request pending\./);
      assert.doesNotMatch(remainingList.body, /Please add a mystery novel\./);
      assert.doesNotMatch(remainingList.body, /Please add a history book\./);
      assert.doesNotMatch(remainingList.body, /Please add a poetry book\./);

      const authorList = await app.inject({
        method: "GET",
        url: "/my-requests",
        headers: { cookie: readerCookie },
      });
      assert.equal(authorList.statusCode, 200);
      assert.match(authorList.body, /Please add a mystery novel\./);
      assert.match(authorList.body, /accepted/);
      assert.match(authorList.body, /Please add a history book\./);
      assert.match(authorList.body, /rejected/);
      assert.match(authorList.body, /Please add a poetry book\./);
      assert.match(authorList.body, new RegExp(concurrentStatus));
      assert.match(authorList.body, /Leave this request pending\./);
      assert.deepEqual(
        (await database.pool.query("SELECT id, title FROM books ORDER BY id"))
          .rows,
        booksBefore.rows,
      );
    } finally {
      await app.close();
      await database.close();
    }
  },
);
