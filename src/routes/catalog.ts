import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { isHttpError, requireUser } from "../http/access.js";
import { escapeHtml } from "../views.js";
import { csrfTokenForSession } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";
import { listCatalog, searchCatalog, type CatalogBook, type CatalogSort } from "../search/catalog.js";

export type CatalogRouteOptions = {
  database: Queryable;
  sessionSecret: string;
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
  const matchReason = book.matchReason
    ? `<p class="book-meta">${escapeHtml(book.matchReason)}</p>`
    : "";
  return `<li>
    <a class="book-cover cover-${coverVariant}" href="${bookUrl}" aria-label="Открыть карточку книги: ${escapeHtml(book.title)}"><span>${escapeHtml(book.title)}</span></a>
    <a class="book-title" href="${bookUrl}">${escapeHtml(book.title)}</a>
    ${suffix}${matchReason}${deleteForm}
  </li>`;
}

function booksMarkup(
  books: readonly CatalogBook[],
  role: Role,
  csrfToken: string,
  query: string | undefined,
): string {
  if (query === "") {
    return `<p class="empty-state" role="status">Введите название, автора или описание книги.</p>`;
  }
  if (books.length === 0) {
    if (query !== undefined) {
      return `<p class="empty-state" role="status">По этому запросу ничего не найдено.</p>`;
    }
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>В каталоге пока нет книг</strong><p>Новые книги появятся здесь.</p></div>`;
  }
  return `<ul class="catalog-grid">${books.map((book) => bookItem(book, role, csrfToken)).join("")}</ul>`;
}

function sortHref(sort: CatalogSort, query: string | undefined): string {
  const params = new URLSearchParams({ sort });
  if (query !== undefined) {
    params.set("q", query);
  }
  return `/?${params}`;
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  options: CatalogRouteOptions,
): void {
  app.get<{ Querystring: { sort?: string; q?: string } }>("/", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const sort = request.query.sort === "popularity" ? "popularity" : "alphabetical";
    const query = request.query.q === undefined
      ? undefined
      : typeof request.query.q === "string" ? request.query.q.trim() : "";
    const books = query === undefined
      ? await listCatalog(options.database, sort)
      : await searchCatalog(options.database, query, sort);
    const template = await readFile(templatePath, "utf8");
    reply.type("text/html; charset=utf-8");
    const csrfToken = csrfTokenForSession(access.sessionToken, options.sessionSecret);
    const content = template.replace(
      "{{books}}",
      () => booksMarkup(books, access.user.role, csrfToken, query),
    );
    const alphabetical = sort === "alphabetical";
    return renderApplicationPage(
      content,
      {
        alphabeticalClass: alphabetical ? "active" : "",
        alphabeticalCurrent: alphabetical ? "page" : "false",
        popularityClass: alphabetical ? "" : "active",
        popularityCurrent: alphabetical ? "false" : "page",
        searchQuery: query,
        searchSort: sort,
        alphabeticalHref: sortHref("alphabetical", query),
        popularityHref: sortHref("popularity", query),
      },
      access.user.role,
      "catalog",
    );
  });
}
