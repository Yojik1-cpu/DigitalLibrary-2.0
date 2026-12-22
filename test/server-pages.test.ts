import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import type { Role, Queryable } from "../src/auth.js";

const sessionSecret = "server-pages-test-secret";

function databaseFor(
  role: Role,
  includePendingRequest = false,
  includeFulfilledRequest = false,
  includeReadBook = true,
): Queryable {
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
          rows: includeReadBook
            ? ([{ id: "7", title: "A <safe> book" }] as Row[])
            : [],
          rowCount: includeReadBook ? 1 : 0,
        };
      }
      if (sql.includes("FROM books")) {
        return {
          rows: [
            {
              id: "7",
              title: "A <safe> book",
              author: "A & B",
              year: 2020,
              total: 1,
            },
          ] as Row[],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM toc")) {
        return {
          rows: [
            { section_id: "13", title: "Opening chapter", anchor: "opening" },
          ] as Row[],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM requests") && sql.includes("status = 'pending'")) {
        return {
          rows: includePendingRequest
            ? ([{
                id: "18",
                message: "Please add a mystery novel.",
                status: "pending",
                book_id: null,
                book_title: null,
              }] as Row[])
            : [],
          rowCount: includePendingRequest ? 1 : 0,
        };
      }
      if (sql.includes("FROM requests") && sql.includes("author_id = $1")) {
        return {
          rows: includeFulfilledRequest
            ? ([{
                id: "25",
                message: "I would like this title.",
                status: "fulfilled",
                book_id: "7",
                book_title: "A <safe> book",
              }] as Row[])
            : [],
          rowCount: includeFulfilledRequest ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function cookieFor(): string {
  return `dl_session=${createSessionToken("42", sessionSecret)}`;
}

test("server pages use integrated styles and role-aware application navigation", async () => {
  const readerApp = buildApp({
    database: databaseFor("reader"),
    sessionSecret,
  });
  const librarianApp = buildApp({
    database: databaseFor("librarian", true),
    sessionSecret,
  });
  const emptyLibrarianApp = buildApp({
    database: databaseFor("librarian"),
    sessionSecret,
  });
  const fulfilledReaderApp = buildApp({
    database: databaseFor("reader", false, true),
    sessionSecret,
  });
  const missingBookReaderApp = buildApp({
    database: databaseFor("reader", false, false, false),
    sessionSecret,
  });

  try {
    const login = await readerApp.inject({ method: "GET", url: "/login" });
    assert.equal(login.statusCode, 200);
    assert.match(login.body, /href="\/assets\/library\.css"/);
    assert.match(login.body, /src="\/assets\/library\.js"/);
    assert.match(login.body, /data-login-form/);
    assert.match(login.body, /Добро пожаловать в вашу цифровую библиотеку/);
    assert.match(login.body, /class="welcome-book"/);
    assert.match(login.body, /class="login-welcome"/);
    assert.match(login.body, /name="login"/);
    assert.match(login.body, /name="password"/);
    assert.match(login.body, /method="post" action="\/login"/);
    assert.doesNotMatch(
      login.body,
      /login-books|Следующая идея|Дизайн<br>паттернов|Чистый<br>код|Архитектура|Ваша библиотека — в одном шаге/,
    );

    const css = await readerApp.inject({
      method: "GET",
      url: "/assets/library.css",
    });
    const js = await readerApp.inject({
      method: "GET",
      url: "/assets/library.js",
    });
    assert.equal(css.headers["content-type"], "text/css; charset=utf-8");
    const baseStyles = css.body.split("@media", 1)[0];
    assert.match(baseStyles, /\.catalog-grid\s*\{[^}]*display:\s*grid/);
    assert.match(baseStyles, /\.book-summary\s*\{[^}]*display:\s*grid/);
    assert.match(baseStyles, /\.group-actions\s*\{[^}]*display:\s*flex/);
    assert.match(css.body, /\.book-cover:focus-visible/);
    assert.match(css.body, /\.login-intro \{[^}]*align-items: center/);
    assert.match(css.body, /@media \(max-width: 884px\)/);
    assert.match(css.body, /group-picker-dialog::backdrop/);
    assert.match(js.body, /data-login-form/);
    assert.match(js.body, /showModal\(\)/);
    assert.match(js.body, /data-group-membership-action/);
    assert.match(js.body, /data-group-picker-close/);
    assert.match(js.body, /groupPickerInvoker\.focus\(\)/);

    const readerCookie = cookieFor();
    const readerCatalog = await readerApp.inject({
      method: "GET",
      url: "/",
      headers: { cookie: readerCookie },
    });
    assert.equal(readerCatalog.statusCode, 200);
    assert.match(readerCatalog.body, /role="search"/);
    assert.match(readerCatalog.body, /data-semantic-shelf/);
    assert.match(readerCatalog.body, /data-order="relevance"/);
    assert.match(readerCatalog.body, /data-order="alphabetical"/);
    assert.match(readerCatalog.body, /href="#meaning"/);
    assert.match(readerCatalog.body, /<input name="q" type="search"/);
    assert.match(readerCatalog.body, /<details class="catalog-filter-panel"\s*>\s*<summary>Расширенный поиск<\/summary>/);
    assert.match(readerCatalog.body, /name="title"/);
    assert.match(readerCatalog.body, /name="author"/);
    assert.match(readerCatalog.body, /name="content"/);
    assert.match(readerCatalog.body, /<dialog [^>]*data-book-modal/);
    assert.match(readerCatalog.body, /href="\/my-requests"/);
    assert.match(readerCatalog.body, /href="\/my-groups">Мои группы/);
    assert.doesNotMatch(readerCatalog.body, /href="\/my-library"/);
    assert.doesNotMatch(readerCatalog.body, /data-group-picker-book=/);
    assert.doesNotMatch(readerCatalog.body, /group-picker-dialog/);
    assert.doesNotMatch(readerCatalog.body, /data-confirm=/);
    assert.match(readerCatalog.body, /A &lt;safe&gt; book/);
    assert.match(
      readerCatalog.body,
      /<a class="book-cover cover-\d+" href="\/books\/7" aria-label="Открыть карточку книги: A &lt;safe&gt; book">/,
    );
    assert.match(readerCatalog.body, /A &amp; B/);
    assert.doesNotMatch(readerCatalog.body, /Выберите книгу для чтения/);
    assert.match(readerCatalog.body, /aria-current="page"/);
    assert.doesNotMatch(readerCatalog.body, /site-footer|Ваша библиотека всегда рядом/);

    const bookCard = await readerApp.inject({
      method: "GET",
      url: "/books/7",
      headers: { cookie: readerCookie },
    });
    assert.equal(bookCard.statusCode, 200);
    assert.match(bookCard.body, /href="\/assets\/library\.css"/);
    assert.match(bookCard.body, /href="\/my-requests"/);
    assert.match(bookCard.body, /aria-current="page">Каталог/);
    assert.match(bookCard.body, /Вернуться в каталог/);
    assert.match(bookCard.body, /data-group-picker-book="7"/);
    assert.match(bookCard.body, />В группы<\/button>/);
    assert.match(
      bookCard.body,
      /<div class="book-card-actions">[\s\S]*href="\/">Вернуться в каталог<\/a>[\s\S]*data-group-picker-book="7"/,
    );
    assert.match(bookCard.body, /aria-haspopup="dialog"/);
    assert.match(bookCard.body, /id="group-picker-dialog"/);
    assert.doesNotMatch(bookCard.body, /class="first-group-panel"/);
    assert.match(bookCard.body, /Opening chapter/);
    assert.doesNotMatch(bookCard.body, /edit-book-link|Редактировать/);
    assert.match(bookCard.body, /href="\/reader\/7\?entry=continue">Продолжить чтение/);

    const librarianBookCard = await librarianApp.inject({
      method: "GET",
      url: "/books/7",
      headers: { cookie: cookieFor() },
    });
    assert.equal(librarianBookCard.statusCode, 200);
    assert.match(
      librarianBookCard.body,
      /href="\/books\/7\/edit">Редактировать/,
    );

    const reading = await readerApp.inject({
      method: "GET",
      url: "/books/7/read",
      headers: { cookie: readerCookie },
    });
    assert.equal(reading.statusCode, 200);
    assert.match(reading.body, /data-book-id="7"/);
    assert.match(reading.body, /A &lt;safe&gt; book/);
    assert.doesNotMatch(reading.body, /A <safe> book/);

    const missingBookPlaceholder = await missingBookReaderApp.inject({
      method: "GET",
      url: "/books/999/read",
      headers: { cookie: readerCookie },
    });
    assert.equal(missingBookPlaceholder.statusCode, 404);
    const invalidBookPlaceholder = await readerApp.inject({
      method: "GET",
      url: "/books/not-a-number/read",
      headers: { cookie: readerCookie },
    });
    assert.equal(invalidBookPlaceholder.statusCode, 404);
    const oversizedBookPlaceholder = await readerApp.inject({
      method: "GET",
      url: "/books/9223372036854775808/read",
      headers: { cookie: readerCookie },
    });
    assert.equal(oversizedBookPlaceholder.statusCode, 404);

    const myRequests = await readerApp.inject({
      method: "GET",
      url: "/my-requests",
      headers: { cookie: readerCookie },
    });
    assert.equal(myRequests.statusCode, 200);
    assert.match(myRequests.body, /action="\/my-requests"/);
    assert.match(myRequests.body, /name="_csrf"/);
    assert.match(myRequests.body, /Вы ещё не отправляли заявки/);
    assert.doesNotMatch(myRequests.body, /site-footer|Ваша библиотека всегда рядом/);

    const myLibrary = await readerApp.inject({
      method: "GET",
      url: "/my-library",
      headers: { cookie: readerCookie },
    });
    assert.equal(myLibrary.statusCode, 404);

    const fulfilledRequests = await fulfilledReaderApp.inject({
      method: "GET",
      url: "/my-requests",
      headers: { cookie: readerCookie },
    });
    assert.equal(fulfilledRequests.statusCode, 200);
    assert.match(fulfilledRequests.body, /data-status="fulfilled">Выполнена/);
    assert.match(
      fulfilledRequests.body,
      /href="\/books\/7">Открыть книгу «A &lt;safe&gt; book»/,
    );

    const librarianToken = createSessionToken("42", sessionSecret);
    const librarianCatalog = await librarianApp.inject({
      method: "GET",
      url: "/",
      headers: { cookie: `dl_session=${librarianToken}` },
    });
    assert.equal(librarianCatalog.statusCode, 200);
    const modal = await librarianApp.inject({ url: "/books/7?view=dialog", headers: { cookie: cookieFor() } });
    assert.match(modal.body, /data-book-detail/);
    assert.match(modal.body, /href="\/books\/7\/edit"/);
    assert.doesNotMatch(modal.body, /group-picker-dialog|<html/);
    assert.match(librarianCatalog.body, /href="\/requests"/);
    assert.match(librarianCatalog.body, /href="\/manage-books">Управление книгами/);
    assert.match(librarianCatalog.body, /data-confirm="Удалить эту книгу\?/);
    assert.match(
      librarianCatalog.body,
      new RegExp(
        `value="${csrfTokenForSession(librarianToken, sessionSecret)}"`,
      ),
    );

    const moderation = await librarianApp.inject({
      method: "GET",
      url: "/requests",
      headers: { cookie: cookieFor() },
    });
    assert.equal(moderation.statusCode, 200);
    assert.match(moderation.body, /Принять в работу/);
    assert.match(moderation.body, /отмечайте решение по каждой заявке/);
    assert.doesNotMatch(moderation.body, /пополняйте коллекцию/);
    assert.match(moderation.body, /Please add a mystery novel\./);
    assert.match(moderation.body, /href="\/requests\?status=in_progress"/);
    assert.match(moderation.body, /href="\/requests\?status=closed"/);
    assert.match(moderation.body, /name="_csrf"/);
    assert.doesNotMatch(moderation.body, /site-footer|Ваша библиотека всегда рядом/);

    const management = await librarianApp.inject({
      method: "GET",
      url: "/manage-books",
      headers: { cookie: cookieFor() },
    });
    assert.equal(management.statusCode, 200);
    assert.match(management.body, /aria-current="page">Управление книгами/);
    assert.match(management.body, /href="\/manage-books\/upload"/);
    assert.match(management.body, /Добавить книгу/);
    assert.doesNotMatch(management.body, /недоступно|не подключён/);
    const uploadPage = await librarianApp.inject({
      method: "GET",
      url: "/manage-books/upload",
      headers: { cookie: cookieFor() },
    });
    assert.equal(uploadPage.statusCode, 200);
    assert.match(uploadPage.body, /enctype="multipart\/form-data"/);
    assert.match(uploadPage.body, /name="epub"/);
    const readerOnManagement = await readerApp.inject({
      method: "GET",
      url: "/manage-books",
      headers: { cookie: readerCookie },
    });
    assert.equal(readerOnManagement.statusCode, 403);
    const readerOnUpload = await readerApp.inject({
      method: "GET",
      url: "/manage-books/upload",
      headers: { cookie: readerCookie },
    });
    assert.equal(readerOnUpload.statusCode, 403);

    const emptyModeration = await emptyLibrarianApp.inject({
      method: "GET",
      url: "/requests",
      headers: { cookie: cookieFor() },
    });
    assert.equal(emptyModeration.statusCode, 200);
    assert.match(emptyModeration.body, /Новых заявок нет/);
  } finally {
    await readerApp.close();
    await librarianApp.close();
    await emptyLibrarianApp.close();
    await fulfilledReaderApp.close();
    await missingBookReaderApp.close();
  }
});
