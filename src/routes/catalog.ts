import { lexicalSet } from "../search/catalog.js";
import { findBooks } from "../search/semantic.js";
import { revisionOf, scopeFor, type SearchService } from "../search/search-results.js";
import type { ResultMeta } from "../contracts/search.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { deny, isHttpError, requireUser } from "../http/access.js";
import { escapeHtml } from "../views.js";
import { csrfTokenForSession } from "../http/forms.js";
import { coverContents, coverStyle } from "./book-card.js";
import { renderApplicationPage } from "../page.js";
import { listCatalog, catalogPage, type CatalogBook, type CatalogPage, type CatalogSort } from "../search/catalog.js";

export type CatalogRouteOptions = {
  search: SearchService;
  database: Queryable;
  sessionSecret: string;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/catalog.html",
);

function bookItem(
  book: CatalogBook,
  role: Role,
  csrfToken: string,
): string {
  const coverVariant = coverStyle(book);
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
  const matchReason = book.matchReason?.startsWith("Автор:")
    ? `<span class="catalog-sr">${escapeHtml(book.matchReason)}</span>` : "";
  return `<li${book.passage ? " data-passage" : ""}>
    <a class="book-cover cover-${coverVariant}" href="${bookUrl}" aria-label="Открыть карточку книги: ${escapeHtml(book.title)}">${coverContents(book, coverVariant)}</a>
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
      return `<p class="empty-state" role="status">По этому запросу ничего не найдено. Попробуйте часть названия или фамилию автора.</p>`;
    }
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>В каталоге пока нет книг</strong><p>Новые книги появятся здесь.</p></div>`;
  }
  return `<ul class="catalog-grid">${books.map((book) => bookItem(book, role, csrfToken)).join("")}</ul>`;
}

type Query = { view?: string; revision?: string; resultId?: string; q?: string; sort?: string; page?: string; size?: string; branch?: string };
type Selection = { q?: string; sort: CatalogSort; page: number; size: number };
const defaultSize = 6;

function selection(params: Query): Selection | null {
  const q = params.q === undefined ? undefined : typeof params.q === "string" ? params.q.trim() : "";
  const sort = !q || params.sort === "alphabetical" ? "alphabetical" : "relevance";
  const number = (value: string | undefined, fallback: number) => value === undefined ? fallback
    : typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  const page = number(params.page, 1);
  const size = number(params.size, defaultSize);
  if (!Number.isSafeInteger(size) || size > 96 || !Number.isSafeInteger((page - 1) * size)) return null;
  return { q, sort, page, size };
}

function getPage(database: Queryable, { q, sort, page, size }: Selection) {
  return q === undefined ? listCatalog(database, page, size) : catalogPage(database, q, sort, page, size);
}

function catalogHref({ q, sort, page, size }: Selection): string {
  const params = new URLSearchParams();
  if (q !== undefined) {
    params.set("sort", sort);
    params.set("q", q);
  }
  if (page > 1) params.set("page", String(page));
  if (size !== defaultSize) params.set("size", String(size));
  return params.size ? `/?${params}` : "/";
}

function pagination(current: Selection, result: CatalogPage): string {
  const { page, size, total } = result;
  const last = Math.ceil(total / size);
  if (last < 2 && page === 1) return "";
  const link = (n: number, label: string, text: string, rel?: "next" | "prev") => {
    const href = escapeHtml(catalogHref({ ...current, page: n }));
    return `<a href="${href}" aria-label="${label}"${rel ? ` rel="${rel}"` : ""}${n === page ? ' aria-current="page"' : ""}>${text}</a>`;
  };
  const links: string[] = [];
  if (page > 1) links.push(link(Math.max(1, Math.min(last, page - 1)), "Предыдущая страница", "‹", "prev"));
  let previous = 0;
  const numbers = last <= 7
    ? Array.from({ length: last }, (_, i) => i + 1)
    : [1, page - 1, page, page + 1, last].filter(n => n >= 1 && n <= last);
  for (const n of new Set(numbers)) {
    if (n - previous > 1) links.push('<span aria-hidden="true">…</span>');
    links.push(link(n, `Страница ${n}`, String(n)));
    previous = n;
  }
  if (page < last) links.push(link(page + 1, "Следующая страница", "›", "next"));
  const jump = last > 5 ? `<form action="/" method="get" class="page-jump">
    ${current.q === undefined ? "" : `<input type="hidden" name="q" value="${escapeHtml(current.q)}">`}
    <input type="hidden" name="sort" value="${current.sort}">
    <input type="hidden" name="size" value="${size}">
    <label>Страница <input type="number" inputmode="numeric" name="page" min="1" max="${last}" required value="${Math.min(last,page)}" autocomplete="off"></label>
    <button type="submit">Перейти</button></form>` : "";
  return `<nav class="catalog-pages" aria-label="Страницы каталога">${links.join("")}${jump}</nav>`;
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  options: CatalogRouteOptions,
): void {
  app.get<{ Querystring: Query }>("/api/search/catalog", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const current = selection(request.query);
    const { branch = "lexical", revision: expected, resultId } = request.query;
    if (!current || (branch !== "lexical" && branch !== "semantic") ||
        (branch === "semantic" && (!current.q || (!expected && !resultId)))) {
      return reply.code(400).send({ error: "Неверные параметры поиска" });
    }
    reply.header("Cache-Control", "private, no-store");
    const { search, database } = options;
    const { q = "", sort, page, size } = current;
    const revision = q ? await revisionOf(search) : "";
    const stale = () => reply.code(409).send({ error: "Обновите результаты поиска" });
    if (expected && expected !== revision) return stale();
    const respond = async (result: CatalogPage, meta: ResultMeta) => {
      if (q && revision !== await revisionOf(search)) return stale();
      const markup = request.query.view === "shelf"
        ? (q && !result.total ? "" : booksMarkup(result.items, access.user.role,
            csrfTokenForSession(access.sessionToken, options.sessionSecret), current.q)) + pagination(current, result)
        : undefined;
      return { ...result, ...meta, markup, readerId: access.user.id };
    };
    if (branch === "lexical") {
      const result = await getPage(database, current);
      return respond(result, { revision, partial: false, status: result.total ? "found" : "not_found" });
    }
    const scope = scopeFor(access, search, q, revision);
    let key = resultId;
    if (!key) {
      const { items, ...meta } = await findBooks(search, q, search.profile?.candidates ?? 0, await lexicalSet(database, q));
      if (revision !== await revisionOf(search)) return stale();
      if (meta.status === "indexing" || meta.status === "unavailable") {
        return respond({ items: [], total: 0, page, size }, { ...meta, revision });
      }
      key = search.results.save(scope, items, meta.partial);
    }
    const cached = search.results.read(key, scope);
    if (cached.code !== 200) return reply.code(cached.code).send({ error: "Результат недоступен" });
    const { items: ranked, partial } = cached.entry;
    const ids = ranked.map(item => item.id);
    const order = sort === "alphabetical" ? "title,id" : "array_position($1::bigint[],id)";
    const { rows } = await database.query<CatalogBook>(
      `SELECT id,title,author,year FROM books WHERE id=ANY($1::bigint[]) ORDER BY ${order} LIMIT $2 OFFSET $3`,
      [ids, size, (page - 1) * size],
    );
    const passages = new Map(ranked.map(item => [item.id, item.passage]));
    const items = rows.map(book => ({ ...book, passage: passages.get(book.id) }));
    return respond({ page, size, items, total: ids.length },
      { revision, status: ids.length ? "found" : "not_found", partial, resultId: key });
  });

  app.get<{ Querystring: Query }>("/", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) return reply.redirect("/login");
    const current = selection(request.query);
    if (!current) return reply.code(400).send({ error: "Неверный номер или размер страницы" });

    const { q, sort } = current;
    const revision = q ? await revisionOf(options.search) : "";
    const result = await getPage(options.database, current);
    const template = await readFile(templatePath, "utf8");
    const csrf = csrfTokenForSession(access.sessionToken, options.sessionSecret);
    const books = result.total && !result.items.length
      ? '<p class="empty-state" role="status">Такой страницы нет. Выберите другую страницу.</p>'
      : booksMarkup(result.items, access.user.role, csrf, q);
    const alphabetical = sort === "alphabetical";
    const content = renderApplicationPage(
      template,
      {
        revision, sort, readerId: access.user.id,
        mode: q ? "results" : "home",
        alphabeticalCurrent: alphabetical ? "page" : "false",
        relevanceCurrent: alphabetical ? "false" : "page",
        searchQuery: q,
        alphabeticalHref: catalogHref({ ...current, sort: "alphabetical", page: 1 }),
        relevanceHref: catalogHref({ ...current, sort: "relevance", page: 1 }),
        sectionName: q ? "Совпадения" : "Все книги",
        count: String(result.total),
        page: String(result.page),
        size: String(result.size),
      },
      access.user.role,
      "catalog",
    );
    reply.type("text/html; charset=utf-8").header("Cache-Control", "private, no-store");
    const initial = q && !result.total ? "<noscript>" + books + "</noscript>" : books;
    return content.replace("<!-- shelf -->", () => initial + pagination(current, result));
  });
}
