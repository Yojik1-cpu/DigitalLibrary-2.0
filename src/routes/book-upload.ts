import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { BookStoreError, type BookDraft } from "../books/store.js";
import {
  cancelBookUploadDraft,
  createBookUploadDraft,
  findBookUploadDraft,
  removeExpiredBookUploadDrafts,
  saveBookUploadDraft,
  uploadSessionHash,
  type BookUploadDraftDatabase,
  type BookUploadDraftMetadata,
  type BookUploadDraftPreview,
} from "../books/upload-drafts.js";
import type { Role } from "../auth.js";
import type { BookDeleteDatabase } from "./book-delete.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { parseBook } from "../import/book-parser.js";
import { uploadLimits, type UploadLimits } from "../import/limits.js";
import { renderApplicationPage } from "../page.js";
import { escapeHtml } from "../views.js";

type BookUploadOptions = {
  database: BookDeleteDatabase;
  sessionSecret: string;
  uploadLimits?: UploadLimits;
};

type UploadFile = {
  filename: string;
  bytes: Buffer;
};

type UploadResult =
  | { ok: true; file: UploadFile }
  | { ok: false; status: 400 | 413; message: string };

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/book-upload.html",
);
const reviewTemplatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/book-upload-review.html",
);

type MetadataFields = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string;
};

type MetadataFormResult =
  | { ok: true; fields: MetadataFields; metadata: BookUploadDraftMetadata }
  | { ok: false; fields: MetadataFields; message: string };

const emptyMetadataFields: MetadataFields = {
  title: "",
  author: "",
  year: "",
  description: "",
  tags: "",
};

function uploadPage(
  role: Role,
  sessionToken: string,
  options: BookUploadOptions,
  error = "",
): Promise<string> {
  return readFile(templatePath, "utf8").then((template) =>
    renderApplicationPage(
      template,
      {
        csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
        error,
        maxFileSizeMb: String(
          Math.floor((options.uploadLimits ?? uploadLimits).maxCompressedBytes / (1024 * 1024)),
        ),
      },
      role,
      "book-management",
    ),
  );
}

function fieldsFromPreview(preview: BookUploadDraftPreview): MetadataFields {
  return {
    title: preview.title,
    author: preview.author ?? "",
    year: preview.year === null ? "" : String(preview.year),
    description: preview.description ?? "",
    tags: preview.tags.join("\n"),
  };
}

function fieldsFromBody(body: unknown): MetadataFields {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ...emptyMetadataFields };
  }
  const record = body as Record<string, unknown>;
  return {
    title: typeof record.title === "string" ? record.title : "",
    author: typeof record.author === "string" ? record.author : "",
    year: typeof record.year === "string" ? record.year : "",
    description:
      typeof record.description === "string" ? record.description : "",
    tags: typeof record.tags === "string" ? record.tags : "",
  };
}

function parseMetadataForm(body: unknown): MetadataFormResult {
  const fields = fieldsFromBody(body);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, fields, message: "Проверьте заполнение формы." };
  }

  const record = body as Record<string, unknown>;
  if (
    Object.keys(emptyMetadataFields).some(
      (field) => typeof record[field] !== "string",
    )
  ) {
    return { ok: false, fields, message: "Проверьте заполнение формы." };
  }
  if (Object.values(fields).some((value) => value.includes("\0"))) {
    return {
      ok: false,
      fields,
      message: "Поля не должны содержать нулевой символ.",
    };
  }

  const title = fields.title.trim();
  if (!title) {
    return { ok: false, fields, message: "Укажите название книги." };
  }

  const yearText = fields.year.trim();
  let year: number | null = null;
  if (yearText) {
    if (!/^[1-9]\d{0,3}$/.test(yearText)) {
      return {
        ok: false,
        fields,
        message: "Год должен быть целым числом от 1 до 9999.",
      };
    }
    year = Number(yearText);
  }

  return {
    ok: true,
    fields,
    metadata: {
      title,
      author: fields.author.trim() || null,
      year,
      description: fields.description.trim() || null,
      tags: fields.tags
        .split(/\r?\n/)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0),
    },
  };
}

function previewContents(entries: BookUploadDraftPreview["toc"]): string {
  if (entries.length === 0) return "";
  const items = entries.map(({ title, depth }) =>
    `<li data-depth="${depth}" style="margin-inline-start:${depth}em">${escapeHtml(title)}</li>`,
  );
  return `<section class="contents"><h2>Содержание</h2><ol>${items.join("")}</ol></section>`;
}

function reviewPage(
  role: Role,
  sessionToken: string,
  options: BookUploadOptions,
  preview: BookUploadDraftPreview,
  fields: MetadataFields,
  error = "",
): Promise<string> {
  return readFile(reviewTemplatePath, "utf8").then((template) =>
    renderApplicationPage(
      template,
      {
        csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
        draftId: preview.id,
        title: fields.title,
        author: fields.author,
        year: fields.year,
        description: fields.description,
        tags: fields.tags,
        sectionCount: String(preview.sectionCount),
        imageCount: String(preview.imageCount),
        error,
      },
      role,
      "book-management",
    ).replace("<!-- book-contents -->", () => previewContents(preview.toc)),
  );
}

function draftDatabase(
  options: BookUploadOptions,
): BookUploadDraftDatabase | null {
  const connect = options.database.connect;
  return connect
    ? { connect: connect.bind(options.database) }
    : null;
}

function validDraftId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

async function unavailableDraftPage(
  reply: FastifyReply,
  role: Role,
  sessionToken: string,
  options: BookUploadOptions,
): Promise<FastifyReply> {
  reply.type("text/html; charset=utf-8");
  return reply.code(404).send(
    await uploadPage(
      role,
      sessionToken,
      options,
      "Предварительный просмотр истёк или больше не доступен. Загрузите книгу ещё раз.",
    ),
  );
}

function csrfError(
  request: FastifyRequest,
  sessionToken: string,
  secret: string,
  body?: unknown,
) {
  const tokenHeader = request.headers["x-csrf-token"];
  return rejectCookieMutation(
    {
      method: request.method,
      headers: {
        "x-csrf-token": typeof tokenHeader === "string" ? tokenHeader : undefined,
      },
      body,
    },
    sessionToken,
    secret,
  );
}

function multipartErrorKind(
  request: FastifyRequest,
  error: unknown,
): "large" | "invalid" | null {
  const errors = request.server.multipartErrors;
  if (error instanceof errors.RequestFileTooLargeError) {
    return "large";
  }
  const invalidErrors = [
    errors.PartsLimitError,
    errors.FilesLimitError,
    errors.FieldsLimitError,
    errors.PrototypeViolationError,
    errors.InvalidMultipartContentTypeError,
    errors.PrematureCloseError,
  ];
  return invalidErrors.some((ErrorType) => error instanceof ErrorType)
    ? "invalid"
    : null;
}

async function discardFile(file: NodeJS.ReadableStream): Promise<void> {
  for await (const _chunk of file as AsyncIterable<Buffer>) {
    // Drain rejected multipart streams so the request can finish cleanly.
  }
}

async function readUpload(
  request: FastifyRequest,
  sessionToken: string,
  secret: string,
): Promise<UploadResult> {
  if (!request.isMultipart()) {
    return {
      ok: false,
      status: 400,
      message: "Выберите книгу в формате EPUB или FB2.",
    };
  }

  const headerValid = !csrfError(request, sessionToken, secret);
  let csrfValidated = headerValid;
  let csrfFieldSeen = false;
  let firstPart = true;
  let invalidParts = false;
  let filename: string | null = null;
  let bytes: Buffer | null = null;

  try {
    for await (const part of request.parts()) {
      if (firstPart) {
        firstPart = false;
        if (
          !headerValid &&
          (part.type !== "field" || part.fieldname !== "_csrf")
        ) {
          invalidParts = true;
        }
      }

      if (part.type === "field") {
        if (
          part.fieldname !== "_csrf" ||
          csrfFieldSeen ||
          typeof part.value !== "string" ||
          part.valueTruncated
        ) {
          invalidParts = true;
          continue;
        }
        csrfFieldSeen = true;
        const error = csrfError(request, sessionToken, secret, {
          _csrf: part.value,
        });
        if (error) {
          invalidParts = true;
        } else {
          csrfValidated = true;
        }
        continue;
      }

      if (
        part.fieldname !== "epub" ||
        filename !== null ||
        !csrfValidated ||
        invalidParts
      ) {
        invalidParts = true;
        await discardFile(part.file);
        continue;
      }
      filename = part.filename;
      bytes = await part.toBuffer();
      if (part.file.truncated) {
        return {
          ok: false,
          status: 413,
          message: "Файл превышает допустимый размер.",
        };
      }
    }
  } catch (error) {
    const kind = multipartErrorKind(request, error);
    if (kind === "large") {
      return {
        ok: false,
        status: 413,
        message: "Файл превышает допустимый размер.",
      };
    }
    if (kind === "invalid") {
      return {
        ok: false,
        status: 400,
        message: "Не удалось прочитать данные формы загрузки.",
      };
    }
    throw error;
  }

  if (!csrfValidated || !csrfFieldSeen && !headerValid) {
    return {
      ok: false,
      status: 400,
      message: "Не удалось подтвердить отправку формы. Обновите страницу и повторите попытку.",
    };
  }
  if (invalidParts || !filename || !bytes?.length) {
    return {
      ok: false,
      status: 400,
      message: "Выберите один непустой файл книги.",
    };
  }
  return { ok: true, file: { filename, bytes } };
}

function bookDraftFrom(
  book: Extract<Awaited<ReturnType<typeof parseBook>>, { ok: true }>["book"],
): BookDraft {
  const title = book.title.trim();
  const parsedYear = Number.parseInt(book.year, 10);
  const year =
    /^\d{4}$/.test(book.year) &&
    Number.isSafeInteger(parsedYear) &&
    parsedYear >= 1
      ? parsedYear
      : null;
  const images = new Map<
    string,
    BookDraft["images"][number]
  >();
  const sections = book.sections.map((section, index) => {
    const ordinal = index + 1;
    for (const image of section.images) {
      if (!images.has(image.sourcePath)) {
        images.set(image.sourcePath, {
          sectionOrdinal: ordinal,
          sourcePath: image.sourcePath,
          mediaType: image.mediaType,
          content: image.content,
        });
      }
    }
    return {
      ordinal,
      title: section.title,
      plainText: section.plainText,
      safeHtml: section.safeHtml,
    };
  });
  return {
    title,
    author: book.author.trim() || null,
    year,
    description: book.description.trim() || null,
    tags: book.tags,
    sections,
    images: [...images.values()],
    toc: book.toc,
  };
}

export function registerBookUploadRoutes(
  app: FastifyInstance,
  options: BookUploadOptions,
): void {
  app.get("/manage-books/upload", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }
    const librarian = requireRole(access.user, "librarian");
    if (isHttpError(librarian)) {
      return deny(reply, librarian);
    }

    const database = draftDatabase(options);
    if (database) {
      await removeExpiredBookUploadDrafts(database);
    }
    reply.type("text/html; charset=utf-8");
    return uploadPage(librarian.role, access.sessionToken, options);
  });

  app.post("/manage-books/upload", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return deny(reply, access);
    }
    const librarian = requireRole(access.user, "librarian");
    if (isHttpError(librarian)) {
      return deny(reply, librarian);
    }
    const database = draftDatabase(options);
    if (!database) {
      request.log.error("Book upload requires a transactional database pool");
      reply.type("text/html; charset=utf-8");
      return reply.code(500).send(
        await uploadPage(
          librarian.role,
          access.sessionToken,
          options,
          "Хранилище книг временно недоступно.",
        ),
      );
    }

    const upload = await readUpload(
      request,
      access.sessionToken,
      options.sessionSecret,
    );
    if (!upload.ok) {
      reply.type("text/html; charset=utf-8");
      return reply
        .code(upload.status)
        .send(
          await uploadPage(
            librarian.role,
            access.sessionToken,
            options,
            upload.message,
          ),
        );
    }

    const parsed = await parseBook(
      upload.file.filename,
      upload.file.bytes,
      options.uploadLimits ?? uploadLimits,
    );
    if (!parsed.ok) {
      reply.type("text/html; charset=utf-8");
      return reply.code(400).send(
        await uploadPage(
          librarian.role,
          access.sessionToken,
          options,
          parsed.error === "format"
            ? "Выберите книгу в формате EPUB или FB2."
            : "Не удалось прочитать книгу. Проверьте файл и его размер.",
        ),
      );
    }
    const draft = bookDraftFrom(parsed.book);
    try {
      const draftId = await createBookUploadDraft(
        database,
        uploadSessionHash(access.sessionToken),
        draft,
      );
      return reply.code(303).redirect(`/manage-books/review/${draftId}`);
    } catch (error) {
      request.log.error({ err: error }, "Failed to store parsed book draft");
      reply.type("text/html; charset=utf-8");
      return reply.code(500).send(
        await uploadPage(
          librarian.role,
          access.sessionToken,
          options,
          "Не удалось подготовить книгу к проверке. Попробуйте позже.",
        ),
      );
    }
  });

  app.get<{ Params: { draftId: string } }>(
    "/manage-books/review/:draftId",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.redirect("/login");
      }
      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }
      const database = draftDatabase(options);
      if (!database) {
        throw new Error("Book review requires a transactional database pool");
      }
      const { draftId } = request.params;
      if (!validDraftId(draftId)) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }

      const preview = await findBookUploadDraft(
        database,
        draftId,
        uploadSessionHash(access.sessionToken),
      );
      if (!preview) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }

      reply.type("text/html; charset=utf-8");
      return reviewPage(
        librarian.role,
        access.sessionToken,
        options,
        preview,
        fieldsFromPreview(preview),
      );
    },
  );

  app.post<{ Params: { draftId: string } }>(
    "/manage-books/review/:draftId/save",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }
      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }
      const database = draftDatabase(options);
      if (!database) {
        throw new Error("Book review requires a transactional database pool");
      }
      const { draftId } = request.params;
      if (!validDraftId(draftId)) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }

      const sessionHash = uploadSessionHash(access.sessionToken);
      const preview = await findBookUploadDraft(database, draftId, sessionHash);
      if (!preview) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }

      const csrf = csrfError(
        request,
        access.sessionToken,
        options.sessionSecret,
        request.body,
      );
      if (csrf) {
        reply.type("text/html; charset=utf-8");
        return reply.code(csrf.status).send(
          await reviewPage(
            librarian.role,
            access.sessionToken,
            options,
            preview,
            fieldsFromPreview(preview),
            "Форма устарела. Обновите страницу и повторите попытку.",
          ),
        );
      }

      const form = parseMetadataForm(request.body);
      if (!form.ok) {
        reply.type("text/html; charset=utf-8");
        return reply.code(400).send(
          await reviewPage(
            librarian.role,
            access.sessionToken,
            options,
            preview,
            form.fields,
            form.message,
          ),
        );
      }

      try {
        const stored = await saveBookUploadDraft(
          database,
          draftId,
          sessionHash,
          form.metadata,
        );
        if (!stored) {
          return unavailableDraftPage(
            reply,
            librarian.role,
            access.sessionToken,
            options,
          );
        }
        return reply.code(303).redirect(`/books/${stored.id}`);
      } catch (error) {
        if (error instanceof BookStoreError) {
          reply.type("text/html; charset=utf-8");
          return reply.code(400).send(
            await reviewPage(
              librarian.role,
              access.sessionToken,
              options,
              preview,
              form.fields,
              "В файле недостаточно читаемого содержимого для сохранения книги.",
            ),
          );
        }
        request.log.error({ err: error }, "Failed to save reviewed book");
        reply.type("text/html; charset=utf-8");
        return reply.code(500).send(
          await reviewPage(
            librarian.role,
            access.sessionToken,
            options,
            preview,
            form.fields,
            "Не удалось сохранить книгу. Повторите попытку позже.",
          ),
        );
      }
    },
  );

  app.post<{ Params: { draftId: string } }>(
    "/manage-books/review/:draftId/cancel",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }
      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }
      const database = draftDatabase(options);
      if (!database) {
        throw new Error("Book review requires a transactional database pool");
      }
      const { draftId } = request.params;
      if (!validDraftId(draftId)) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }

      const sessionHash = uploadSessionHash(access.sessionToken);
      const csrf = csrfError(
        request,
        access.sessionToken,
        options.sessionSecret,
        request.body,
      );
      if (csrf) {
        const preview = await findBookUploadDraft(
          database,
          draftId,
          sessionHash,
        );
        if (!preview) {
          return unavailableDraftPage(
            reply,
            librarian.role,
            access.sessionToken,
            options,
          );
        }
        reply.type("text/html; charset=utf-8");
        return reply.code(csrf.status).send(
          await reviewPage(
            librarian.role,
            access.sessionToken,
            options,
            preview,
            fieldsFromPreview(preview),
            "Форма устарела. Обновите страницу и повторите попытку.",
          ),
        );
      }

      const cancelled = await cancelBookUploadDraft(
        database,
        draftId,
        sessionHash,
      );
      if (!cancelled) {
        return unavailableDraftPage(
          reply,
          librarian.role,
          access.sessionToken,
          options,
        );
      }
      return reply.code(303).redirect("/manage-books/upload");
    },
  );
}
