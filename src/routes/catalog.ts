import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { isHttpError, requireUser } from "../http/access.js";
import { escapeHtml } from "../views.js";
import { csrfTokenForSession } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";

export type CatalogRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

type CatalogBook = {
  id: string;
  title: string;
  author: string | null;
  year: number | null;
};

const COVER_COUNT = 6;

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/catalog.html",
);

function bookItem(
  book: CatalogBook,
  role: Role,
  csrfToken: string,
): string {
  const numericId = Number.parseInt(book.id, 10);
  const coverVariant = Number.isSafeInteger(numericId)
    ? Math.abs(numericId) % COVER_COUNT
    : 0;
  const details = [
    book.author ? `<span>${escapeHtml(book.author)}</span>` : "",
    book.year === null ? "" : `<span>${escapeHtml(String(book.year))}</span>`,
  ].filter((detail) => detail.length > 0);
  const suffix =
    details.length > 0
      ? `<p class="book-meta">${details.join('<span aria-hidden="true">·</span>')}</p>`
      : "";
  const deleteForm =
    role === "librarian"
      ? `<form method="post" action="/books/${escapeHtml(String(book.id))}/delete" data-confirm="Удалить эту книгу? Это действие нельзя отменить."><input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}"><button class="delete-book" type="submit">Удалить книгу</button></form>`
      : "";
  const bookUrl = `/books/${escapeHtml(String(book.id))}`;
  const groupPickerButton =
    role === "reader"
      ? `<button class="catalog-group-button" type="button" data-group-picker-book="${escapeHtml(String(book.id))}" aria-haspopup="dialog" aria-controls="group-picker-dialog" aria-label="Группы для книги «${escapeHtml(book.title)}»">В группы</button>`
      : "";
  return `<li>
    <a class="book-cover cover-${coverVariant}" href="${bookUrl}" aria-label="Открыть карточку книги: ${escapeHtml(book.title)}"><span>${escapeHtml(book.title)}</span></a>
    <a class="book-title" href="${bookUrl}">${escapeHtml(book.title)}</a>
    ${suffix}${groupPickerButton}${deleteForm}
  </li>`;
}

function booksMarkup(
  books: readonly CatalogBook[],
  role: Role,
  csrfToken: string,
): string {
  if (books.length === 0) {
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>В каталоге пока нет книг</strong><p>Новые книги появятся здесь.</p></div>`;
  }
  return `<ul class="catalog-grid">${books.map((book) => bookItem(book, role, csrfToken)).join("")}</ul>`;
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  options: CatalogRouteOptions,
): void {
  app.get<{ Querystring: { sort?: string } }>("/", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const books = await options.database.query<CatalogBook>(
      request.query.sort === "popularity"
        ? `SELECT id, title, author, year
           FROM books
           ORDER BY open_count DESC, title ASC, id ASC`
        : `SELECT id, title, author, year
           FROM books
           ORDER BY title ASC, id ASC`,
    );
    const template = await readFile(templatePath, "utf8");
    reply.type("text/html; charset=utf-8");
    const csrfToken = csrfTokenForSession(access.sessionToken, options.sessionSecret);
    const content = template.replace(
      "{{books}}",
      `${booksMarkup(books.rows, access.user.role, csrfToken)}${access.user.role === "reader" ? '<dialog class="group-picker-dialog" id="group-picker-dialog" aria-label="Добавить книгу в группу"><div data-group-picker-content role="status">Загрузка списка групп…</div></dialog>' : ""}`,
    );
    const alphabetical = request.query.sort !== "popularity";
    return renderApplicationPage(
      content,
      {
        alphabeticalClass: alphabetical ? "active" : "",
        alphabeticalCurrent: alphabetical ? "page" : "false",
        popularityClass: alphabetical ? "" : "active",
        popularityCurrent: alphabetical ? "false" : "page",
      },
      access.user.role,
      "catalog",
    );
  });
}
