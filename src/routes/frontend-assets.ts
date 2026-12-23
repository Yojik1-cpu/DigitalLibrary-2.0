import { gzipText } from "../http/gzip-text.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";

const assetsDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../frontend",
);

export function registerFrontendAssetRoutes(app: FastifyInstance): void {
  app.get("/assets/library.css", { onSend: gzipText }, async (_request, reply) => {
    reply.type("text/css; charset=utf-8");
    return readFile(path.join(assetsDirectory, "library.css"));
  });

  app.get("/assets/library.js", { onSend: gzipText }, async (_request, reply) => {
    reply.type("text/javascript; charset=utf-8");
    return readFile(path.join(assetsDirectory, "library.js"));
  });
}
