import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { renderApplicationPage } from "../page.js";

type PlaceholderOptions = {
  database: Queryable;
  sessionSecret: string;
};

type BookRow = {
  id: string;
  title: string;
};

const viewPath = (filename: string) =>
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    `../../views/${filename}`,
  );

function normalizeBookId(value: string): string | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }

  const normalized = value.replace(/^0+/, "");
  if (
    normalized.length === 0 ||
    normalized.length > 19 ||
    (normalized.length === 19 && normalized > "9223372036854775807")
  ) {
    return null;
  }
  return normalized;
}

export function registerSectionPlaceholderRoutes(
  app: FastifyInstance,
  options: PlaceholderOptions,
): void {
  app.get("/my-library", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const reader = requireRole(access.user, "reader");
    if (isHttpError(reader)) {
      return deny(reply, reader);
    }

    reply.type("text/html; charset=utf-8");
    return renderApplicationPage(
      await readFile(viewPath("my-library.html"), "utf8"),
      {},
      reader.role,
      "my-library",
    );
  });

  app.get("/manage-books", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const librarian = requireRole(access.user, "librarian");
    if (isHttpError(librarian)) {
      return deny(reply, librarian);
    }

    reply.type("text/html; charset=utf-8");
    return renderApplicationPage(
      await readFile(viewPath("book-management.html"), "utf8"),
      {},
      librarian.role,
      "book-management",
    );
  });

  app.get<{ Params: { bookId: string } }>(
    "/books/:bookId/read",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.redirect("/login");
      }

      const bookId = normalizeBookId(request.params.bookId);
      if (!bookId) {
        return reply.code(404).type("text/html; charset=utf-8").send(
          "<p>Book not found.</p>",
        );
      }

      const result = await options.database.query<BookRow>(
        "SELECT id, title FROM books WHERE id = $1",
        [bookId],
      );
      const book = result.rows[0];
      if (!book) {
        return reply.code(404).type("text/html; charset=utf-8").send(
          "<p>Book not found.</p>",
        );
      }

      reply.type("text/html; charset=utf-8");
      return renderApplicationPage(
        await readFile(viewPath("book-reader-placeholder.html"), "utf8"),
        {
          bookTitle: book.title,
          bookId: book.id,
        },
        access.user.role,
        "catalog",
      );
    },
  );
}
