import { lexicalSet, structuredSet, structuredCatalogPage, type CatalogCriteria } from "../search/catalog.js";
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
      return `<p class="empty-state" role="status">По этому запросу ничего не найдено. Попробуйте изменить или убрать один из фильтров.</p>`;
    }
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>В каталоге пока нет книг</strong><p>Новые книги появятся здесь.</p></div>`;
  }
  return `<ul class="catalog-grid">${books.map((book) => bookItem(book, role, csrfToken)).join("")}</ul>`;
}

const criteriaFields = ["title", "author", "content", "tag", "description", "year"] as const;
type Query = { view?: string; revision?: string; resultId?: string; q?: string; sort?: string; page?: string; size?: string; branch?: string; semantic?: string; contentMode?: string } &
  Partial<Record<typeof criteriaFields[number], string>>;
type Selection = { q?: string; criteria?: CatalogCriteria; semantic: boolean; sort: CatalogSort; page: number; size: number };
const defaultSize = 6;

function selection(params: Query): Selection | null {
  const criteria: CatalogCriteria = {};
  for (const field of criteriaFields) {
    const value = params[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 500) return null;
    if (value.trim()) criteria[field] = value.trim();
  }
  if (criteria.year && !/^[1-9]\d{0,3}$/.test(criteria.year)) return null;
  if (params.contentMode !== undefined && params.contentMode !== "words" && params.contentMode !== "phrase") return null;
  if (params.semantic !== undefined && params.semantic !== "1" && params.semantic !== "0") return null;
  if (params.q !== undefined && (typeof params.q !== "string" || params.q.length > 500)) return null;
  const advanced = criteriaFields.some(field => params[field] !== undefined);
  const hasCriteria = Object.keys(criteria).length > 0;
  if (criteria.content) criteria.contentMode = params.contentMode === "phrase" ? "phrase" : "words";
  const q = advanced ? undefined : params.q?.trim();
  const sort = !(q || hasCriteria) || params.sort === "alphabetical" ? "alphabetical" : "relevance";
  const number = (value: string | undefined, fallback: number) => value === undefined ? fallback
    : typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  const page = number(params.page, 1);
  const size = number(params.size, defaultSize);
  if (!Number.isSafeInteger(size) || size > 96 || !Number.isSafeInteger((page - 1) * size)) return null;
  return { q, criteria: hasCriteria ? criteria : undefined, semantic: !!criteria.content && params.semantic === "1", sort, page, size };
}

function identity(current: Selection): string {
  return current.criteria ? JSON.stringify(current.criteria) : current.q ?? "";
}

function getPage(database: Queryable, { q, criteria, sort, page, size }: Selection) {
  return criteria ? structuredCatalogPage(database, criteria, sort, page, size)
    : q === undefined ? listCatalog(database, page, size) : catalogPage(database, q, sort, page, size);
}

function searchParams({ q, criteria, semantic, sort }: Selection): URLSearchParams {
  const params = new URLSearchParams();
  if (q !== undefined || criteria) params.set("sort", sort);
  if (q !== undefined) params.set("q", q);
  if (criteria) {
    for (const field of criteriaFields) if (criteria[field]) params.set(field, criteria[field]!);
    if (criteria.contentMode) params.set("contentMode", criteria.contentMode);
    if (semantic) params.set("semantic", "1");
  }
  return params;
}

function catalogHref(current: Selection): string {
  const params = searchParams(current);
  if (current.page > 1) params.set("page", String(current.page));
  if (current.size !== defaultSize) params.set("size", String(current.size));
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
    ${[...searchParams(current)].map(([key, value]) => `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join("")}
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
        (branch === "semantic" && (!(current.criteria ? current.semantic && current.criteria.content : current.q) || (!expected && !resultId)))) {
      return reply.code(400).send({ error: "Неверные параметры поиска" });
    }
    reply.header("Cache-Control", "private, no-store");
    const { search, database } = options;
    const { q, criteria, sort, page, size } = current;
    const keyQuery = identity(current);
    const revision = q || current.semantic ? await revisionOf(search) : "";
    const stale = () => reply.code(409).send({ error: "Обновите результаты поиска" });
    if (expected && expected !== revision) return stale();
    const respond = async (result: CatalogPage, meta: ResultMeta) => {
      if (revision && revision !== await revisionOf(search)) return stale();
      const markup = request.query.view === "shelf"
        ? booksMarkup(result.items, access.user.role,
            csrfTokenForSession(access.sessionToken, options.sessionSecret), criteria ? keyQuery : q) + pagination(current, result)
        : undefined;
      return { ...result, ...meta, markup, readerId: access.user.id };
    };
    if (branch === "lexical") {
      const result = await getPage(database, current);
      return respond(result, { revision, partial: false, status: result.total ? "found" : "not_found" });
    }
    const scope = scopeFor(access, search, keyQuery, revision);
    let key = resultId;
    if (!key) {
      const { items, ...meta } = await findBooks(search, criteria?.content ?? q ?? "", search.profile?.candidates ?? 0,
        criteria ? structuredSet(criteria) : await lexicalSet(database, q ?? ""),
        criteria ? structuredSet(criteria, false) : undefined);
      if (revision !== await revisionOf(search)) return stale();
      if (meta.status === "indexing" || meta.status === "unavailable") {
        return respond({ items: [], total: 0, page, size }, { ...meta, revision });
      }
      key = search.results.save(scope, items, meta.partial, criteria?.content ?? q);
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

    const { q, criteria, sort, semantic } = current;
    const keyQuery = identity(current);
    const revision = q || semantic ? await revisionOf(options.search) : "";
    const result = await getPage(options.database, current);
    const template = await readFile(templatePath, "utf8");
    const csrf = csrfTokenForSession(access.sessionToken, options.sessionSecret);
    const books = result.total && !result.items.length
      ? '<p class="empty-state" role="status">Такой страницы нет. Выберите другую страницу.</p>'
      : booksMarkup(result.items, access.user.role, csrf, criteria ? keyQuery : q);
    const alphabetical = sort === "alphabetical";
    const content = renderApplicationPage(
      template,
      {
        revision, sort, readerId: access.user.id,
        mode: keyQuery ? "results" : "home",
        alphabeticalCurrent: alphabetical ? "page" : "false",
        relevanceCurrent: alphabetical ? "false" : "page",
        legacyQuery: q,
        legacyQueryHidden: q ? "" : "hidden",
        ...criteria,
        semanticChecked: semantic ? "checked" : "",
        phraseSelected: criteria?.contentMode === "phrase" ? "selected" : "",
        alphabeticalHref: catalogHref({ ...current, sort: "alphabetical", page: 1 }),
        relevanceHref: catalogHref({ ...current, sort: "relevance", page: 1 }),
        sectionName: keyQuery ? "Совпадения" : "Все книги",
        count: String(result.total),
        page: String(result.page),
        size: String(result.size),
      },
      access.user.role,
      "catalog",
    );
    reply.type("text/html; charset=utf-8").header("Cache-Control", "private, no-store");
    return content.replace("<!-- shelf -->", () => books + pagination(current, result));
  });
}
