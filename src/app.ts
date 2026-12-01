import { parse as parseQueryString } from "node:querystring";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool } from "pg";
import { registerAuthRoutes, type AuthRouteOptions } from "./routes/auth.js";
import { registerBookCardRoutes } from "./routes/book-card.js";
import {
  registerBookDeleteRoutes,
  type BookDeleteDatabase,
} from "./routes/book-delete.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerFrontendAssetRoutes } from "./routes/frontend-assets.js";
import { registerLibrarianRequestsRoutes } from "./routes/requests-librarian.js";
import { registerReaderRequestsRoutes } from "./routes/requests-reader.js";
import { registerSectionPlaceholderRoutes } from "./routes/section-placeholders.js";

export type AppOptions = Omit<Partial<AuthRouteOptions>, "database"> & {
  database?: BookDeleteDatabase;
  logger?: boolean;
};

export function buildApp(options: AppOptions = {}): FastifyInstance {
  const database =
    options.database ??
    new Pool({
      connectionString: process.env.DATABASE_URL,
    });
  const sessionSecret =
    options.sessionSecret ??
    (process.env.SESSION_SECRET ||
      (process.env.NODE_ENV === "test" ? "test-session-secret" : undefined));

  if (!sessionSecret) {
    throw new Error("SESSION_SECRET must be set outside tests");
  }

  const app = Fastify({ logger: options.logger ?? false });
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, parseQueryString(body as string));
    },
  );
  registerAuthRoutes(app, { database, sessionSecret });
  registerFrontendAssetRoutes(app);
  registerCatalogRoutes(app, { database, sessionSecret });
  registerBookCardRoutes(app, { database, sessionSecret });
  registerBookDeleteRoutes(app, { database, sessionSecret });
  registerLibrarianRequestsRoutes(app, { database, sessionSecret });
  registerReaderRequestsRoutes(app, { database, sessionSecret });
  registerSectionPlaceholderRoutes(app, { database, sessionSecret });
  app.get("/health", async () => ({
    status: "ok",
  }));
  return app;
}
