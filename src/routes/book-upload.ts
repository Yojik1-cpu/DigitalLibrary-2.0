import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BookStoreError, insertBook, type BookDraft } from "../books/store.js";
import type { Role } from "../auth.js";
import type { BookDeleteDatabase } from "./book-delete.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { parseEpub } from "../import/epub-parser.js";
import { uploadLimits, type UploadLimits } from "../import/limits.js";
import { renderApplicationPage } from "../page.js";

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
      message: "Выберите файл EPUB для загрузки.",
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
      message: "Выберите один непустой файл EPUB.",
    };
  }
  return { ok: true, file: { filename, bytes } };
}

function bookDraftFrom(
  book: Extract<Awaited<ReturnType<typeof parseEpub>>, { ok: true }>["book"],
): BookDraft | null {
  const title = book.title.trim();
  if (!title) {
    return null;
  }
  const parsedYear = Number.parseInt(book.year, 10);
  const year =
    /^\d{4}$/.test(book.year) && Number.isSafeInteger(parsedYear)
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
  const toc = sections.flatMap((section) =>
    section.title
      ? [
          {
            sectionOrdinal: section.ordinal,
            title: section.title,
            anchor: null,
          },
        ]
      : [],
  );
  return {
    title,
    author: book.author.trim() || null,
    year,
    description: book.description.trim() || null,
    tags: book.tags,
    sections,
    images: [...images.values()],
    toc,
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
    if (!options.database.connect) {
      request.log.error("EPUB upload requires a transactional database pool");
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

    const parsed = await parseEpub(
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
            ? "Файл не является EPUB-книгой."
            : "Не удалось прочитать EPUB. Проверьте целостность и размер файла.",
        ),
      );
    }
    const draft = bookDraftFrom(parsed.book);
    if (!draft) {
      reply.type("text/html; charset=utf-8");
      return reply.code(400).send(
        await uploadPage(
          librarian.role,
          access.sessionToken,
          options,
          "В EPUB не найдено название книги. Добавить книгу без названия нельзя.",
        ),
      );
    }

    try {
      const connect = options.database.connect;
      const stored = await insertBook(
        { connect: connect.bind(options.database) },
        draft,
      );
      return reply.code(303).redirect(`/books/${stored.id}`);
    } catch (error) {
      if (error instanceof BookStoreError) {
        reply.type("text/html; charset=utf-8");
        return reply.code(400).send(
          await uploadPage(
            librarian.role,
            access.sessionToken,
            options,
            "В EPUB недостаточно читаемого содержимого для добавления книги.",
          ),
        );
      }
      request.log.error({ err: error }, "Failed to store uploaded EPUB");
      reply.type("text/html; charset=utf-8");
      return reply.code(500).send(
        await uploadPage(
          librarian.role,
          access.sessionToken,
          options,
          "Не удалось сохранить книгу. Повторите попытку позже.",
        ),
      );
    }
  });
}
