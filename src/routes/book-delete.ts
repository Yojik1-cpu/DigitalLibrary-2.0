import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { rejectCookieMutation } from "../http/forms.js";

export type BookDeleteDatabase = Queryable & {
  connect?: Pool["connect"];
};

export type BookDeleteRouteOptions = {
  database: BookDeleteDatabase;
  sessionSecret: string;
};

function notFound(reply: FastifyReply) {
  return reply.code(404).send({ error: "Not found" });
}

export function registerBookDeleteRoutes(
  app: FastifyInstance,
  options: BookDeleteRouteOptions,
): void {
  app.post<{ Params: { bookId: string } }>(
    "/books/:bookId/delete",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }

      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }

      const csrfTokenHeader = request.headers["x-csrf-token"];
      const csrfError = rejectCookieMutation(
        {
          method: request.method,
          headers: {
            "x-csrf-token":
              typeof csrfTokenHeader === "string" ? csrfTokenHeader : undefined,
          },
          body: request.body,
        },
        access.sessionToken,
        options.sessionSecret,
      );
      if (csrfError) {
        return deny(reply, csrfError);
      }

      const { bookId } = request.params;
      if (!/^\d+$/.test(bookId)) {
        return notFound(reply);
      }

      if (!options.database.connect) {
        throw new Error("Book deletion requires a transactional database pool");
      }

      const client = await options.database.connect();
      try {
        await client.query("BEGIN");
        const deleted = await client.query(
          "DELETE FROM books WHERE id = $1 RETURNING id",
          [bookId],
        );
        if (deleted.rowCount !== 1) {
          await client.query("ROLLBACK");
          return notFound(reply);
        }
        await client.query("COMMIT");
        return reply.code(303).redirect("/");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  );
}
