import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ReaderBook, ReaderSection } from "../contracts/book.js";
import { deny, isHttpError, requireUser } from "../http/access.js";
import type { AuthRouteOptions } from "./auth.js";

type Params = { bookId: string };
type Context = { groupId?: string };
const notFound = { status: 404, error: "Book content not found" } as const;
const allowedImages = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function validId(id: string): boolean {
  return /^[1-9]\d{0,18}$/.test(id) && (id.length < 19 || id <= "9223372036854775807");
}

async function readerAccess(
  request: FastifyRequest<{ Params: Params; Querystring: Context }>,
  options: AuthRouteOptions,
) {
  const access = await requireUser(request, options);
  if (isHttpError(access)) return access;
  const { bookId } = request.params;
  if (!validId(bookId)) return notFound;
  const { groupId } = request.query;
  if (groupId !== undefined) {
    if (typeof groupId !== "string" || !validId(groupId)) return notFound;
    const membership = await options.database.query(
      `SELECT 1 FROM group_books AS membership
       JOIN groups AS g ON g.id = membership.group_id
       WHERE membership.book_id = $1 AND g.id = $2 AND g.owner_id = $3`,
      [bookId, groupId, access.user.id],
    );
    if (!membership.rowCount) return notFound;
  }
  return access;
}

export function registerReaderContentRoutes(app: FastifyInstance, options: AuthRouteOptions): void {
  app.get<{ Params: Params; Querystring: Context }>("/api/books/:bookId/content", async (request, reply) => {
    const access = await readerAccess(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const { rows } = await options.database.query<{ first_section_id: string | null }>(
      `SELECT (SELECT id FROM sections WHERE book_id = b.id ORDER BY ordinal LIMIT 1) AS first_section_id
       FROM books AS b WHERE b.id = $1`,
      [request.params.bookId],
    );
    if (!rows[0]) return deny(reply, notFound);
    reply.header("Cache-Control", "no-store");
    const book: ReaderBook = { firstSectionId: rows[0].first_section_id, role: access.user.role };
    return book;
  });

  app.get<{ Params: Params & { sectionId: string }; Querystring: Context }>(
    "/api/books/:bookId/sections/:sectionId",
    async (request, reply) => {
      const access = await readerAccess(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId, sectionId } = request.params;
      if (!validId(sectionId)) return deny(reply, notFound);
      const { rows } = await options.database.query<ReaderSection>(
        `SELECT s.id, s.title, s.plain_text AS "plainText", s.safe_html AS "safeHtml",
           (SELECT id FROM sections WHERE book_id = s.book_id AND ordinal < s.ordinal
            ORDER BY ordinal DESC LIMIT 1) AS "previousSectionId",
           (SELECT id FROM sections WHERE book_id = s.book_id AND ordinal > s.ordinal
            ORDER BY ordinal LIMIT 1) AS "nextSectionId"
         FROM sections AS s WHERE s.book_id = $1 AND s.id = $2`,
        [bookId, sectionId],
      );
      if (!rows[0]) return deny(reply, notFound);
      const section = rows[0];
      // The EPUB parser stores local image references relative to the book.
      section.safeHtml = section.safeHtml.replace(
        /(<img\b[^>]*\ssrc=")images\//gi,
        `$1/api/books/${bookId}/images/`,
      );
      reply.header("Cache-Control", "no-store");
      return section;
    },
  );

  app.get<{ Params: Params & { "*": string } }>("/api/books/:bookId/images/*", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const { bookId, "*": sourcePath } = request.params;
    if (!validId(bookId) || !sourcePath || sourcePath.includes("\0")) return deny(reply, notFound);
    const { rows } = await options.database.query<{ media_type: string; content: Buffer }>(
      "SELECT media_type, content FROM images WHERE book_id = $1 AND source_path = $2",
      [bookId, sourcePath],
    );
    const image = rows[0];
    if (!image || !allowedImages.has(image.media_type)) return deny(reply, notFound);
    return reply.type(image.media_type).header("Cache-Control", "private, no-store")
      .header("X-Content-Type-Options", "nosniff").send(image.content);
  });
}
