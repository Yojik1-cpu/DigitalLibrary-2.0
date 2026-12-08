import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser, type HttpError } from "../http/access.js";
import type { ReaderBookmarks } from "../contracts/bookmark.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";

type Options = { database: Queryable & { connect?: Pool["connect"] }; sessionSecret: string };
type Fields = {
  sectionId?: unknown;
  offset?: unknown;
  endOffset?: unknown;
  title?: unknown;
  description?: unknown;
  placements?: unknown;
};

const notFound = { status: 404, error: "Not found" } as const;
const invalidPosition = { status: 400, error: "Invalid bookmark position" } as const;

export function validBookmarkId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value)
    && (value.length < 19 || value <= "9223372036854775807");
}

function validOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= 0 && value <= 2147483647;
}

function optionalText(value: unknown, limit: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.includes("\0")) return undefined;
  const text = value.trim();
  return Array.from(text).length <= limit ? text || null : undefined;
}

export async function requireBookmarkReader(request: FastifyRequest, options: Options) {
  const access = await requireUser(request, options);
  if (isHttpError(access)) return access;
  const reader = requireRole(access.user, "reader");
  if (isHttpError(reader)) return reader;
  const token = request.headers["x-csrf-token"];
  return rejectCookieMutation({
    method: request.method,
    headers: { "x-csrf-token": typeof token === "string" ? token : undefined },
    body: request.body,
  }, access.sessionToken, options.sessionSecret) ?? access;
}

export async function deleteBookmark(
  database: Queryable,
  bookmarkId: string,
  readerId: string,
  bookId?: string,
): Promise<HttpError | null> {
  const removed = await database.query(
    `DELETE FROM bookmarks
     WHERE id = $1 AND reader_id = $2
       AND ($3::bigint IS NULL OR book_id = $3)
     RETURNING id`,
    [bookmarkId, readerId, bookId ?? null],
  );
  if (removed.rowCount) return null;
  const existing = await database.query("SELECT id FROM bookmarks WHERE id = $1", [bookmarkId]);
  return existing.rowCount ? notFound : null;
}

export function registerBookmarkRoutes(app: FastifyInstance, options: Options): void {
  app.get<{ Params: { bookId: string }; Querystring: { sectionId?: string } }>(
    "/api/books/:bookId/bookmarks",
    async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId } = request.params;
      const { sectionId } = request.query;
      if (!validBookmarkId(bookId) || !validBookmarkId(sectionId)) return deny(reply, notFound);
      const section = await options.database.query(
        "SELECT id FROM sections WHERE book_id = $1 AND id = $2", [bookId, sectionId],
      );
      if (!section.rowCount) return deny(reply, notFound);

      const [bookmarks, groups] = await Promise.all([
        options.database.query<ReaderBookmarks["bookmarks"][number]>(
          `SELECT id, title, start_offset AS offset FROM bookmarks
           WHERE book_id = $1 AND section_id = $2 AND reader_id = $3
           ORDER BY start_offset, id`, [bookId, sectionId, access.user.id],
        ),
        options.database.query<ReaderBookmarks["groups"][number]>(
          `SELECT g.id, g.name FROM groups AS g
           JOIN group_books AS membership ON membership.group_id = g.id
           WHERE membership.book_id = $1 AND g.owner_id = $2
           ORDER BY g.name, g.id`, [bookId, access.user.id],
        ),
      ]);
      const result: ReaderBookmarks = {
        csrfToken: csrfTokenForSession(access.sessionToken, options.sessionSecret),
        bookmarks: bookmarks.rows,
        groups: groups.rows,
      };
      return reply.header("Cache-Control", "no-store").send(result);
    },
  );

  app.post<{ Params: { bookId: string }; Body: Fields }>(
    "/api/books/:bookId/bookmarks",
    async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId } = request.params;
      if (!validBookmarkId(bookId)) return deny(reply, notFound);
      const { sectionId, offset, endOffset: requestedEnd, placements = ["local"] } = request.body ?? {};
      if (!validBookmarkId(sectionId) || !validOffset(offset)) return deny(reply, invalidPosition);

      const title = optionalText(request.body?.title, 120);
      const description = title ? optionalText(request.body?.description, 2000) : null;
      if (title === undefined || description === undefined) {
        return reply.code(400).send({ error: "Invalid bookmark title or description" });
      }
      const endOffset = title ? requestedEnd ?? null : null;
      if (endOffset !== null && (!validOffset(endOffset) || endOffset <= offset)) {
        return deny(reply, invalidPosition);
      }
      if (!Array.isArray(placements) || placements.length === 0 || placements.length > 100
        || !placements.every(value => value === "local" || validBookmarkId(value))) {
        return reply.code(400).send({ error: "Choose valid bookmark placements" });
      }
      const groupIds = [...new Set<string>(placements.filter(value => value !== "local"))];
      if (!options.database.connect) throw new Error("Bookmarks require a transactional database pool");
      const client = await options.database.connect();
      try {
        await client.query("BEGIN");
        const section = await client.query<{ plain_text: string }>(
          "SELECT plain_text FROM sections WHERE book_id = $1 AND id = $2 FOR SHARE",
          [bookId, sectionId],
        );
        const text = section.rows[0]?.plain_text;
        if (text === undefined || offset > text.length || (endOffset !== null && endOffset > text.length)) {
          await client.query("ROLLBACK");
          return deny(reply, text === undefined ? notFound : invalidPosition);
        }
        if (groupIds.length) {
          const eligible = await client.query(
            `SELECT membership.group_id FROM group_books AS membership
             JOIN groups AS g ON g.id = membership.group_id
             WHERE membership.book_id = $1 AND g.owner_id = $2 AND g.id = ANY($3::bigint[])
             FOR KEY SHARE OF membership`,
            [bookId, access.user.id, groupIds],
          );
          if (eligible.rowCount !== groupIds.length) {
            await client.query("ROLLBACK");
            return reply.code(400).send({ error: "Choose your groups that contain this book" });
          }
        }
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO bookmarks (reader_id, book_id, section_id, start_offset, end_offset, title, description)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [access.user.id, bookId, sectionId, offset, endOffset, title, description],
        );
        const { id } = inserted.rows[0];
        const contexts = placements.includes("local") ? [null, ...groupIds] : groupIds;
        await client.query(
          `INSERT INTO bookmark_placements (bookmark_id, book_id, group_id)
           SELECT $1, $2, group_id FROM unnest($3::bigint[]) AS placement(group_id)`,
          [id, bookId, contexts],
        );
        await client.query("COMMIT");
        return reply.code(201).send({ id, position: { sectionId, offset }, endOffset, title, description });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  );

  app.delete<{ Params: { bookmarkId: string } }>(
    "/api/bookmarks/:bookmarkId",
    async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookmarkId } = request.params;
      if (!validBookmarkId(bookmarkId)) return deny(reply, notFound);
      const error = await deleteBookmark(options.database, bookmarkId, access.user.id);
      return error ? deny(reply, error) : reply.code(204).send();
    },
  );
}
