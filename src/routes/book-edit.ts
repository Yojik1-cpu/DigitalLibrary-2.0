import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Queryable } from "../auth.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { escapeHtml } from "../views.js";

export type BookEditRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

type BookFields = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string;
};

type BookRow = {
  title: string;
  author: string | null;
  year: number | null;
  description: string | null;
  tags: string[] | null;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/book-edit.html",
);

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function tagsFrom(value: string): string[] {
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

function yearFrom(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  if (!/^\d{1,4}$/.test(trimmed)) {
    return undefined;
  }
  return Number(trimmed);
}

function formMarkup(bookId: string, fields: BookFields, csrf: string, titleError: boolean): string {
  const titleClass = titleError ? ' class="error"' : "";
  const titleMessage = titleError ? '<p class="error">Title is required.</p>' : "";
  return `<form method="post" action="/books/${escapeHtml(bookId)}/edit">
    <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
    <label>Title <input name="title" value="${escapeHtml(fields.title)}"${titleClass}></label>
    ${titleMessage}
    <label>Author <input name="author" value="${escapeHtml(fields.author)}"></label>
    <label>Year <input name="year" value="${escapeHtml(fields.year)}"></label>
    <label>Description <textarea name="description">${escapeHtml(fields.description)}</textarea></label>
    <label>Tags <input name="tags" value="${escapeHtml(fields.tags)}"></label>
    <button type="submit">Save</button>
  </form>`;
}

function fieldsFromRow(book: BookRow): BookFields {
  return {
    title: book.title,
    author: book.author ?? "",
    year: book.year === null ? "" : String(book.year),
    description: book.description ?? "",
    tags: (book.tags ?? []).join(", "),
  };
}

function fieldsFromBody(body: unknown): BookFields {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  return {
    title: textField(record.title),
    author: textField(record.author),
    year: textField(record.year),
    description: textField(record.description),
    tags: textField(record.tags),
  };
}

async function renderForm(
  reply: FastifyReply,
  bookId: string,
  fields: BookFields,
  csrf: string,
  titleError: boolean,
) {
  const template = await readFile(templatePath, "utf8");
  reply.type("text/html; charset=utf-8");
  return template.replace("{{form}}", formMarkup(bookId, fields, csrf, titleError));
}

export function registerBookEditRoutes(
  app: FastifyInstance,
  options: BookEditRouteOptions,
): void {
  app.get<{ Params: { bookId: string } }>("/books/:bookId/edit", async (request, reply) => {
    const opened = await openEdit(request, reply, options);
    if (!opened) {
      return;
    }
    return renderForm(
      reply,
      opened.bookId,
      fieldsFromRow(opened.book),
      csrfTokenForSession(opened.sessionToken, options.sessionSecret),
      false,
    );
  });

  app.post<{ Params: { bookId: string } }>("/books/:bookId/edit", async (request, reply) => {
    const opened = await openEdit(request, reply, options);
    if (!opened) {
      return;
    }
    const header = request.headers["x-csrf-token"];
    const csrfError = rejectCookieMutation(
      {
        method: request.method,
        headers: { "x-csrf-token": typeof header === "string" ? header : undefined },
        body: request.body,
      },
      opened.sessionToken,
      options.sessionSecret,
    );
    if (csrfError) {
      return deny(reply, csrfError);
    }

    const fields = fieldsFromBody(request.body);
    const csrf = csrfTokenForSession(opened.sessionToken, options.sessionSecret);
    if (fields.title.trim() === "") {
      return renderForm(reply, opened.bookId, fields, csrf, true);
    }
    const year = yearFrom(fields.year);
    if (year === undefined) {
      return renderForm(reply, opened.bookId, fields, csrf, false);
    }

    await options.database.query(
      `UPDATE books
       SET title = $2, author = $3, year = $4, description = $5, tags = $6
       WHERE id = $1`,
      [
        opened.bookId,
        fields.title.trim(),
        optionalText(fields.author),
        year,
        optionalText(fields.description),
        tagsFrom(fields.tags),
      ],
    );
    return reply.redirect(`/books/${opened.bookId}`);
  });
}

async function openEdit(
  request: FastifyRequest<{ Params: { bookId: string } }>,
  reply: FastifyReply,
  options: BookEditRouteOptions,
) {
  const access = await requireUser(request, options);
  if (isHttpError(access)) {
    reply.redirect("/login");
    return null;
  }
  const librarian = requireRole(access.user, "librarian");
  if (isHttpError(librarian)) {
    deny(reply, librarian);
    return null;
  }

  const { bookId } = request.params;
  if (!/^\d+$/.test(bookId)) {
    reply.code(404).type("text/html; charset=utf-8").send("<p>Book not found.</p>");
    return null;
  }
  const books = await options.database.query<BookRow>(
    `SELECT title, author, year, description, tags
     FROM books
     WHERE id = $1`,
    [bookId],
  );
  const book = books.rows[0];
  if (!book) {
    reply.code(404).type("text/html; charset=utf-8").send("<p>Book not found.</p>");
    return null;
  }
  return { bookId, book, sessionToken: access.sessionToken };
}
