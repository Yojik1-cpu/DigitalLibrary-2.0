import { revisionOf, scopeFor, type SearchService } from "../search/search-results.js";
import { semanticPassages, verifyPassages } from "../search/passage-search.js";
import type { FastifyInstance } from "fastify";
import { deny, isHttpError, readerAccess } from "../http/access.js";
import { textPage } from "../search/lexical.js";
import type { AuthRouteOptions } from "./auth.js";

type Query = { revision?: string; resultId?: string; source?: string; groupId?: string; q?: string; branch?: string; page?: string; size?: string; expanded?: string };

export function registerSearchFragmentRoutes(app: FastifyInstance, options: AuthRouteOptions & { search: SearchService }) {
  app.get<{ Params: { bookId: string }; Querystring: Query }>(
    "/api/books/:bookId/search",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const access = await readerAccess(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId } = request.params;
      const { q = "", branch = "lexical", page = "1", size = "30" } = request.query;
      const { source, resultId, revision: expected, groupId } = request.query;
      const expanded = request.query.expanded === "1";
      if ((request.query.expanded !== undefined && (!expanded || branch !== "semantic" || !resultId || source)) ||
          (branch !== "lexical" && branch !== "semantic") ||
          (source !== undefined && (source !== "catalog" || branch !== "semantic" || !resultId)) || typeof q !== "string" ||
          typeof page !== "string" || !/^[1-9]\d*$/.test(page) ||
          typeof size !== "string" || !/^[1-9]\d*$/.test(size) || Number(size) > 100 ||
          !Number.isSafeInteger((Number(page) - 1) * Number(size))) {
        return reply.code(400).send({ error: "Неверные параметры поиска" });
      }
      const book = await options.database.query("SELECT 1 FROM books WHERE id = $1", [bookId]);
      if (!book.rowCount) return reply.code(404).send({ error: "Book content not found" });
      if (!q.trim() && !source) return { status: "not_found", total: 0, hits: [] };

      const service = options.search;
      const target = source ? undefined : bookId;
      const revision = await revisionOf(service, target);
      const stale = () => reply.code(409).send({ error: "Обновите результаты поиска" });
      if (expected && expected !== revision) return stale();
      if (branch === "lexical") {
        const exact = await textPage(options.database, bookId, q, Number(page), Number(size));
        if (revision !== await revisionOf(service, target)) return stale();
        return { ...exact, revision, partial: false };
      }

      const context = source && !groupId ? "catalog" : JSON.stringify([bookId, groupId ?? null]);
      const scope = scopeFor(access, service, q, revision, context);
      let key = resultId;
      if (!key) {
        const result = await semanticPassages(service, bookId, q);
        if (revision !== await revisionOf(service, target)) return stale();
        const current = await readerAccess(request, options);
        if (isHttpError(current)) return deny(reply, current);
        if (!result.items.length) {
          const { items, ...meta } = result;
          return { ...meta, revision, total: 0, hits: [] };
        }
        key = service.results.save(scope, result.items.map(({ position, endOffset, version }) =>
          ({ id: bookId, passage: { position, endOffset, version } })), false, scope.query, result.items.filter(hit => !hit.additional).length);
      }
      const cached = service.results.read(key, scope, !!source && request.query.q === undefined);
      if (cached.code !== 200) return reply.code(cached.code).send({ error: "Результат недоступен" });
      const { items, displayQuery } = cached.entry;
      const available = items.length;
      const total = expanded ? available : (cached.entry.primaryCount ?? available);
      const offset = (Number(page) - 1) * Number(size);
      const selected = source ? items.filter(item => item.id === bookId) : items.slice(offset, Math.min(total, offset + Number(size)));
      const passages = selected.flatMap(item => item.passage ?? []);
      if (source && !passages.length) return reply.code(404).send({ error: "Фрагмент не найден" });
      const hits = await verifyPassages(service, bookId, passages);
      if (!hits || revision !== await revisionOf(service, target)) return stale();
      if (source) return { query: displayQuery, hit: hits[0] };
      return { status: "found", total, available, expanded, hits, revision, resultId: key, partial: false };
    },
  );
}
