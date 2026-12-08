import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import {
  createSessionToken,
  type Queryable,
  type Role,
} from "../src/auth.js";

function databaseFor(role: Role): Queryable {
  return {
    async query<Row>(sql: string): Promise<{ rows: Row[]; rowCount: number }> {
      if (sql.includes("FROM users WHERE id")) {
        return {
          rows: [{ id: "42", login: "test-user", role }] as Row[],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM books WHERE id = $1")) {
        return {
          rows: [{ id: "1", title: "Compiled book" }] as Row[],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test("production build includes server templates and frontend assets", async () => {
  await assert.doesNotReject(access("dist/views/login.html"));
  await assert.doesNotReject(access("dist/views/catalog.html"));
  await assert.doesNotReject(access("dist/views/my-requests.html"));
  await assert.doesNotReject(access("dist/views/requests.html"));
  await assert.doesNotReject(access("dist/views/card.html"));
  await assert.doesNotReject(access("dist/views/book-metadata-edit.html"));
  await assert.doesNotReject(access("dist/views/my-library.html"));
  await assert.doesNotReject(access("dist/views/book-management.html"));
  await assert.doesNotReject(access("dist/views/book-reader-placeholder.html"));
  await assert.doesNotReject(access("dist/views/book-upload-review.html"));
  await assert.doesNotReject(access("dist/views/group-picker.html"));
  await assert.doesNotReject(access("dist/frontend/library.css"));
  await assert.doesNotReject(access("dist/frontend/library.js"));
});

test("compiled routes serve the frontend and their copied page templates", async () => {
  const builtAppPath: string = "../dist/src/app.js";
  const { buildApp } = (await import(builtAppPath)) as {
    buildApp: typeof import("../src/app.js").buildApp;
  };
  const sessionSecret = "compiled-pages-test-secret";
  const readerToken = createSessionToken("42", sessionSecret);
  const librarianToken = createSessionToken("42", sessionSecret);
  const readerApp = buildApp({
    database: databaseFor("reader"),
    sessionSecret,
  });
  const librarianApp = buildApp({
    database: databaseFor("librarian"),
    sessionSecret,
  });

  try {
    const login = await readerApp.inject({ method: "GET", url: "/login" });
    assert.match(login.body, /href="\/assets\/library\.css"/);
    assert.equal(
      (await readerApp.inject({ method: "GET", url: "/assets/library.css" }))
        .statusCode,
      200,
    );
    assert.equal(
      (await readerApp.inject({ method: "GET", url: "/assets/library.js" }))
        .statusCode,
      200,
    );

    const readerCookie = `dl_session=${readerToken}`;
    const catalog = await readerApp.inject({
      method: "GET",
      url: "/",
      headers: { cookie: readerCookie },
    });
    assert.equal(catalog.statusCode, 200);
    assert.match(catalog.body, /В каталоге пока нет книг/);
    const reading = await readerApp.inject({
      method: "GET",
      url: "/books/1/read",
      headers: { cookie: readerCookie },
    });
    assert.equal(reading.statusCode, 200);
    assert.match(reading.body, /Compiled book/);
    assert.doesNotMatch(reading.body, /недоступно|не подключено/);
    const requests = await readerApp.inject({
      method: "GET",
      url: "/my-requests",
      headers: { cookie: readerCookie },
    });
    assert.equal(requests.statusCode, 200);
    assert.match(requests.body, /Вы ещё не отправляли заявки/);
    const myLibrary = await readerApp.inject({
      method: "GET",
      url: "/my-library",
      headers: { cookie: readerCookie },
    });
    assert.equal(myLibrary.statusCode, 200);
    assert.doesNotMatch(myLibrary.body, /недоступно|не подключён/);

    const moderation = await librarianApp.inject({
      method: "GET",
      url: "/requests",
      headers: { cookie: `dl_session=${librarianToken}` },
    });
    assert.equal(moderation.statusCode, 200);
    assert.match(moderation.body, /Новых заявок нет/);
    const bookManagement = await librarianApp.inject({
      method: "GET",
      url: "/manage-books",
      headers: { cookie: `dl_session=${librarianToken}` },
    });
    assert.equal(bookManagement.statusCode, 200);
    assert.match(bookManagement.body, /Управление книгами/);
  } finally {
    await readerApp.close();
    await librarianApp.close();
  }
});
