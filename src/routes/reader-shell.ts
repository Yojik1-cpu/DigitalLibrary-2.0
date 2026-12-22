import { gzipText } from "../http/gzip-text.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isHttpError, requireUser } from "../http/access.js";
import { renderApplicationPage } from "../page.js";
import type { AuthRouteOptions } from "./auth.js";

type ManifestChunk = { file: string; css?: string[]; assets?: string[] };
type Manifest = Record<string, ManifestChunk>;
const contentTypes: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function registerReaderShellRoutes(
  app: FastifyInstance,
  options: AuthRouteOptions,
  buildDirectory = path.resolve("dist/reader"),
): void {
  const renderReader = async (
    request: FastifyRequest<{ Params: { bookId: string } }>,
    reply: FastifyReply,
  ) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) return reply.redirect("/login");

    const id = request.params.bookId.replace(/^0+/, "");
    if (!/^\d{1,19}$/.test(id) || (id.length === 19 && id > "9223372036854775807")) {
      return reply.code(404).send({ error: "Book not found" });
    }
    const { rows } = await options.database.query<{ id: string; title: string }>(
      "SELECT id, title FROM books WHERE id = $1", [id],
    );
    if (!rows[0]) return reply.code(404).send({ error: "Book not found" });

    try {
      // Vite's generated HTML contains the entry, stylesheet and preload URLs for this build.
      const shell = await readFile(path.join(buildDirectory, "index.html"), "utf8");
      const page = shell.replace(
        "<!--SITE_ASSETS-->",
        '<link rel="stylesheet" href="/assets/library.css"><script defer src="/assets/library.js"></script>',
      );
      return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store")
        .send(renderApplicationPage(page, { bookId: rows[0].id, bookTitle: rows[0].title }, access.user.role));
    } catch (error) {
      if (!missingFile(error)) throw error;
      return reply.code(503).send({ error: "Reader build missing. Run npm --prefix web/reader run build." });
    }
  };
  app.get("/reader/:bookId", renderReader);
  app.get("/books/:bookId/read", renderReader);

  app.get<{ Params: { filename: string } }>("/reader-assets/assets/:filename", { onSend: gzipText }, async (request, reply) => {
    const { filename } = request.params;
    if (!/^[\w.-]+$/.test(filename)) return reply.code(404).send();
    const asset = "assets/" + filename;
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(buildDirectory, ".vite/manifest.json"), "utf8"));
    } catch (error) {
      if (!missingFile(error)) throw error;
      return reply.code(503).send({ error: "Reader manifest missing. Run npm --prefix web/reader run build." });
    }
    const listed = Object.values(manifest).some(chunk =>
      chunk.file === asset || chunk.css?.includes(asset) || chunk.assets?.includes(asset));
    if (!listed) return reply.code(404).send();

    const bytes = await readFile(path.join(buildDirectory, asset));
    return reply.type(contentTypes[path.extname(filename)] ?? "application/octet-stream")
      .header("Cache-Control", "public, max-age=31536000, immutable").send(bytes);
  });
}
