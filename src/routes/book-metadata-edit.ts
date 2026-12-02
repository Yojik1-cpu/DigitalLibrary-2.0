import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";

type BookMetadataEditOptions = {
  database: Queryable;
  sessionSecret: string;
};

type BookMetadata = {
  id: string;
  title: string;
  author: string | null;
  year: number | null;
  description: string | null;
  tags: string[] | null;
};

type FormFields = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string;
};

type ParsedForm =
  | {
      ok: true;
      fields: FormFields;
      metadata: {
        title: string;
        author: string | null;
        year: number | null;
        description: string | null;
        tags: string[];
      };
    }
  | { ok: false; fields: FormFields; message: string };

const emptyFields: FormFields = {
  title: "",
  author: "",
  year: "",
  description: "",
  tags: "",
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/book-metadata-edit.html",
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

function valuesFromBook(book: BookMetadata): FormFields {
  return {
    title: book.title,
    author: book.author ?? "",
    year: book.year === null ? "" : String(book.year),
    description: book.description ?? "",
    tags: (book.tags ?? []).join("\n"),
  };
}

function parseForm(body: unknown): ParsedForm {
  const values = { ...emptyFields };
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, fields: values, message: "Проверьте заполнение формы." };
  }

  const record = body as Record<string, unknown>;
  const fieldNames = Object.keys(values) as (keyof FormFields)[];
  if (fieldNames.some((field) => typeof record[field] !== "string")) {
    return { ok: false, fields: values, message: "Проверьте заполнение формы." };
  }
  for (const field of fieldNames) {
    values[field] = typeof record[field] === "string" ? record[field] : "";
  }

  if (Object.values(values).some((value) => value.includes("\0"))) {
    return {
      ok: false,
      fields: values,
      message: "Поля не должны содержать нулевой символ.",
    };
  }

  const title = values.title.trim();
  if (!title) {
    return { ok: false, fields: values, message: "Укажите название книги." };
  }

  const yearText = values.year.trim();
  let year: number | null = null;
  if (yearText) {
    if (!/^[1-9]\d{0,3}$/.test(yearText)) {
      return {
        ok: false,
        fields: values,
        message: "Год должен быть целым числом от 1 до 9999.",
      };
    }
    year = Number(yearText);
  }

  return {
    ok: true,
    fields: values,
    metadata: {
      title,
      author: values.author.trim() || null,
      year,
      description: values.description.trim() || null,
      tags: values.tags
        .split(/\r?\n/)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0),
    },
  };
}

function csrfError(
  request: FastifyRequest,
  sessionToken: string,
  secret: string,
) {
  const tokenHeader = request.headers["x-csrf-token"];
  return rejectCookieMutation(
    {
      method: request.method,
      headers: {
        "x-csrf-token": typeof tokenHeader === "string" ? tokenHeader : undefined,
      },
      body: request.body,
    },
    sessionToken,
    secret,
  );
}

async function editPage(
  role: Role,
  sessionToken: string,
  options: BookMetadataEditOptions,
  bookId: string,
  fields: FormFields,
  error = "",
): Promise<string> {
  const template = await readFile(templatePath, "utf8");
  return renderApplicationPage(
    template,
    {
      bookId,
      csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
      title: fields.title,
      author: fields.author,
      year: fields.year,
      description: fields.description,
      tags: fields.tags,
      error,
    },
    role,
    "catalog",
  );
}

function notFound(reply: FastifyReply) {
  return reply.code(404).type("text/html; charset=utf-8").send("<p>Book not found.</p>");
}

export function registerBookMetadataEditRoutes(
  app: FastifyInstance,
  options: BookMetadataEditOptions,
): void {
  app.get<{ Params: { bookId: string } }>(
    "/books/:bookId/edit",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.redirect("/login");
      }
      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }

      const bookId = normalizeBookId(request.params.bookId);
      if (!bookId) {
        return notFound(reply);
      }
      const result = await options.database.query<BookMetadata>(
        `SELECT id, title, author, year, description, tags
         FROM books
         WHERE id = $1`,
        [bookId],
      );
      const book = result.rows[0];
      if (!book) {
        return notFound(reply);
      }

      reply.type("text/html; charset=utf-8");
      return editPage(
        librarian.role,
        access.sessionToken,
        options,
        book.id,
        valuesFromBook(book),
      );
    },
  );

  app.post<{ Params: { bookId: string } }>(
    "/books/:bookId/edit",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }
      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }

      const bookId = normalizeBookId(request.params.bookId);
      if (!bookId) {
        return notFound(reply);
      }
      const form = parseForm(request.body);
      const csrf = csrfError(request, access.sessionToken, options.sessionSecret);
      if (csrf) {
        reply.type("text/html; charset=utf-8");
        return reply.code(csrf.status).send(
          await editPage(
            librarian.role,
            access.sessionToken,
            options,
            bookId,
            form.fields,
            "Форма устарела. Обновите страницу и повторите попытку.",
          ),
        );
      }
      if (!form.ok) {
        reply.type("text/html; charset=utf-8");
        return reply.code(400).send(
          await editPage(
            librarian.role,
            access.sessionToken,
            options,
            bookId,
            form.fields,
            form.message,
          ),
        );
      }

      const updated = await options.database.query<{ id: string }>(
        `UPDATE books
         SET title = $2, author = $3, year = $4, description = $5, tags = $6
         WHERE id = $1
         RETURNING id`,
        [
          bookId,
          form.metadata.title,
          form.metadata.author,
          form.metadata.year,
          form.metadata.description,
          form.metadata.tags,
        ],
      );
      if (updated.rowCount !== 1) {
        return notFound(reply);
      }
      return reply.code(303).redirect(`/books/${updated.rows[0].id}?updated=1`);
    },
  );
}
