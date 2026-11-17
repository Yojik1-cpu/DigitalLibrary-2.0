import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { isHttpError, requireUser } from "../http/access.js";
import { escapeHtml } from "../views.js";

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

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/catalog.html",
);

function bookItem(book: CatalogBook): string {
  const details = [
    book.author ? `<span>${escapeHtml(book.author)}</span>` : "",
    book.year === null ? "" : `<span>${escapeHtml(String(book.year))}</span>`,
  ].filter((detail) => detail.length > 0);
  const suffix = details.length > 0 ? ` ${details.join(" ")}` : "";
  return `<li><a href="/books/${escapeHtml(String(book.id))}">${escapeHtml(book.title)}</a>${suffix}</li>`;
}

function booksMarkup(books: readonly CatalogBook[]): string {
  if (books.length === 0) {
    return `<p class="empty">No books yet.</p>`;
  }
  return `<ul>${books.map((book) => bookItem(book)).join("")}</ul>`;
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
    return template.replace("{{books}}", booksMarkup(books.rows));
  });
}
