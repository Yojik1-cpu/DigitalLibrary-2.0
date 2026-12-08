import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { Queryable } from "../auth.js";
import type { ContentPosition } from "../contracts/book.js";
import { deny, isHttpError, requireRole, requireUser, type HttpError } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";

type Options = { database: Queryable & { connect?: Pool["connect"] }; sessionSecret: string };
type Params = { bookId: string };
type OpenBody = { openId?: unknown };
type PositionBody = OpenBody & { sectionId?: unknown; offset?: unknown; sequence?: unknown };

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[1-9]\d{0,18}$/.test(id)
    && (id.length < 19 || id <= "9223372036854775807");
}

function validOpenId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(id);
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const notFound = { status: 404, error: "Not found" } as const;

async function readerAccess(request: FastifyRequest<{ Params: Params }>, options: Options) {
  const access = await requireUser(request, options);
  if (isHttpError(access)) return access;
  const reader = requireRole(access.user, "reader");
  if (isHttpError(reader)) return reader;
  const token = request.headers["x-csrf-token"];
  const csrf = rejectCookieMutation({
    method: request.method,
    headers: { "x-csrf-token": typeof token === "string" ? token : undefined },
    body: request.body,
  }, access.sessionToken, options.sessionSecret);
  if (csrf) return csrf;
  return validId(request.params.bookId) ? access : notFound;
}

async function updateBook(
  database: Options["database"],
  bookId: string,
  update: (client: PoolClient) => Promise<HttpError | null>,
): Promise<HttpError | null> {
  if (!database.connect) throw new Error("Reading state requires a transactional database pool");
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    // Keep the book available until its counter or position has been committed.
    const book = await client.query("SELECT id FROM books WHERE id = $1 FOR KEY SHARE", [bookId]);
    const error = book.rowCount ? await update(client) : notFound;
    await client.query(error ? "ROLLBACK" : "COMMIT");
    return error;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function registerReadingStateRoutes(app: FastifyInstance, options: Options): void {
  const positionUrl = "/api/books/:bookId/position";

  app.get<{ Params: Params }>(positionUrl, async (request, reply) => {
    const access = await readerAccess(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const result = await options.database.query<{ section_id: string | null; text_offset: number }>(
      `SELECT p.section_id, p.text_offset FROM books b
       LEFT JOIN reading_places p ON p.book_id = b.id AND p.reader_id = $2
       WHERE b.id = $1`,
      [request.params.bookId, access.user.id],
    );
    const row = result.rows[0];
    if (!row) return deny(reply, notFound);
    const position: ContentPosition | null = row.section_id === null ? null
      : { sectionId: row.section_id, offset: row.text_offset };
    reply.header("Cache-Control", "no-store");
    return { position, csrfToken: csrfTokenForSession(access.sessionToken, options.sessionSecret) };
  });

  app.post<{ Params: Params; Body: OpenBody }>("/api/books/:bookId/open", async (request, reply) => {
    const access = await readerAccess(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const { bookId } = request.params;
    const openId = request.body?.openId;
    if (!validOpenId(openId)) return deny(reply, { status: 400, error: "Invalid openId" });

    const error = await updateBook(options.database, bookId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO reading_opens (reader_id, book_id, open_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`, [access.user.id, bookId, openId],
      );
      if (inserted.rowCount) {
        await client.query("UPDATE books SET open_count = open_count + 1 WHERE id = $1", [bookId]);
      }
      return null;
    });
    return error ? deny(reply, error) : reply.code(204).send();
  });

  app.put<{ Params: Params; Body: PositionBody }>(positionUrl, async (request, reply) => {
    const access = await readerAccess(request, options);
    if (isHttpError(access)) return deny(reply, access);
    const { bookId } = request.params;
    const { openId, sequence, sectionId, offset } = request.body ?? {};
    if (!validOpenId(openId) || !validId(sectionId) || !nonnegative(sequence) || !nonnegative(offset)) {
      return deny(reply, { status: 400, error: "Invalid reading position" });
    }

    const error = await updateBook(options.database, bookId, async (client) => {
      // Serialize displays from this opening, including when another tab has since saved a place.
      const opening = await client.query<{ last_sequence: string | null }>(
        `SELECT last_sequence FROM reading_opens
         WHERE reader_id = $1 AND book_id = $2 AND open_id = $3 FOR UPDATE`,
        [access.user.id, bookId, openId],
      );
      if (!opening.rowCount) return notFound;
      const last = opening.rows[0].last_sequence;
      if (last !== null && sequence <= Number(last)) return null;

      const section = await client.query<{ plain_text: string }>(
        "SELECT plain_text FROM sections WHERE book_id = $1 AND id = $2 FOR SHARE", [bookId, sectionId],
      );
      if (!section.rowCount) return notFound;
      if (offset > section.rows[0].plain_text.length) {
        return { status: 400, error: "Offset exceeds the section's UTF-16 length" };
      }
      await client.query(
        `INSERT INTO reading_places (reader_id, book_id, section_id, text_offset)
         VALUES ($1, $2, $3, $4) ON CONFLICT (reader_id, book_id) DO UPDATE
         SET section_id = EXCLUDED.section_id, text_offset = EXCLUDED.text_offset`,
        [access.user.id, bookId, sectionId, offset],
      );
      await client.query(
        `UPDATE reading_opens SET last_sequence = $4
         WHERE reader_id = $1 AND book_id = $2 AND open_id = $3`,
        [access.user.id, bookId, openId, sequence],
      );
      return null;
    });
    return error ? deny(reply, error) : reply.code(204).send();
  });
}
