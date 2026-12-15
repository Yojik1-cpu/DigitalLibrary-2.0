import { parse as parseQueryString } from "node:querystring";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool } from "pg";
import { registerAuthRoutes, type AuthRouteOptions } from "./routes/auth.js";
import { registerBookCardRoutes } from "./routes/book-card.js";
import { registerBookMetadataEditRoutes } from "./routes/book-metadata-edit.js";
import { registerBookUploadRoutes } from "./routes/book-upload.js";
import { registerBookmarkRoutes } from "./routes/bookmarks.js";
import { registerBookmarkListRoutes } from "./routes/bookmark-lists.js";
import {
  registerBookDeleteRoutes,
  type BookDeleteDatabase,
} from "./routes/book-delete.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerFrontendAssetRoutes } from "./routes/frontend-assets.js";
import { registerGroupsRoutes } from "./routes/groups.js";
import { registerGroupBooksRoutes } from "./routes/group-books.js";
import { registerLibrarianRequestsRoutes } from "./routes/requests-librarian.js";
import { registerReaderRequestsRoutes } from "./routes/requests-reader.js";
import { registerReadingStateRoutes } from "./routes/reading-state.js";
import { registerSearchFragmentRoutes } from "./routes/search-fragments.js";
import { registerReaderContentRoutes } from "./routes/reader-content.js";
import { registerSectionPlaceholderRoutes } from "./routes/section-placeholders.js";
import { registerReaderShellRoutes } from "./routes/reader-shell.js";
import { uploadLimits, type UploadLimits } from "./import/limits.js";
import { dispatchJobs } from "./embedding/index-jobs.js";
import { SearchResults } from "./search/search-results.js";
import type { EmbeddingProfile, SearchProfile } from "./embedding/profile.js";
import { EmbeddingQueue } from "./embedding/queue.js";

declare module "fastify" {
  interface FastifyInstance {
    embeddingQueue: EmbeddingQueue;
  }
}

export type AppOptions = Omit<Partial<AuthRouteOptions>, "database"> & {
  database?: BookDeleteDatabase;
  uploadLimits?: UploadLimits;
  embeddingQueue?: EmbeddingQueue;
  searchProfile?: SearchProfile;
  indexing?: EmbeddingProfile | null;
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
  const profile = options.indexing;
  const embeddingQueue = options.embeddingQueue ?? new EmbeddingQueue(profile ? {
    ollama: profile.ollama, maxInteractive: profile.maxInteractive, batchTimeoutMs: profile.ollama.timeoutMs + 5000,
  } : {});
  const search = { database, profile: options.searchProfile ?? profile, queue: embeddingQueue, results: new SearchResults() };
  app.decorate("embeddingQueue", embeddingQueue);
  const controller = new AbortController();
  let dispatcher: Promise<void> | undefined;
  if (profile !== undefined && database instanceof Pool) {
    app.addHook("onListen", async () => {
      dispatcher = dispatchJobs(database, embeddingQueue, profile, controller.signal,
        cause => app.log.error({ err: cause }, "Indexing failed"));
    });
  }
  app.addHook("onClose", async () => {
    controller.abort();
    search.results.clear();
    await embeddingQueue.close();
    await dispatcher;
    if (!options.database && database instanceof Pool) await database.end();
  });
  const effectiveUploadLimits = options.uploadLimits ?? uploadLimits;
  app.register(multipart, {
    limits: {
      fileSize: effectiveUploadLimits.maxCompressedBytes,
      files: 1,
      fields: 1,
      parts: 2,
      fieldNameSize: 64,
      fieldSize: 1024,
    },
  });
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, parseQueryString(body as string));
    },
  );
  registerAuthRoutes(app, { database, sessionSecret });
  registerFrontendAssetRoutes(app);
  registerCatalogRoutes(app, { database, sessionSecret, search });
  registerBookCardRoutes(app, { database, sessionSecret });
  registerBookMetadataEditRoutes(app, { database, sessionSecret });
  registerBookDeleteRoutes(app, { database, sessionSecret });
  registerBookmarkRoutes(app, { database, sessionSecret });
  registerBookmarkListRoutes(app, { database, sessionSecret });
  registerGroupsRoutes(app, { database, sessionSecret });
  registerGroupBooksRoutes(app, { database, sessionSecret });
  registerBookUploadRoutes(app, {
    database,
    sessionSecret,
    uploadLimits: effectiveUploadLimits,
  });
  registerLibrarianRequestsRoutes(app, { database, sessionSecret });
  registerReaderRequestsRoutes(app, { database, sessionSecret });
  registerReadingStateRoutes(app, { database, sessionSecret });
  registerReaderContentRoutes(app, { database, sessionSecret, search });
  registerSearchFragmentRoutes(app, { database, sessionSecret, search });
  registerSectionPlaceholderRoutes(app, { database, sessionSecret });
  registerReaderShellRoutes(app, { database, sessionSecret });
  app.get("/health", async () => ({
    status: "ok",
  }));
  return app;
}
