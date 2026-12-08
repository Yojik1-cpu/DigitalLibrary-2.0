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

const viewPath = (filename: string) =>
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    `../../views/${filename}`,
  );

export function registerSectionPlaceholderRoutes(
  app: FastifyInstance,
  options: PlaceholderOptions,
): void {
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
}
