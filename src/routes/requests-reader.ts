import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { escapeHtml } from "../views.js";
import { renderApplicationPage } from "../page.js";

type ReaderRequest = {
  id: string;
  message: string;
  status: "pending" | "accepted" | "rejected";
};

type RequestBody = {
  message?: unknown;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/my-requests.html",
);

export type ReaderRequestsRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

function requestListMarkup(requests: readonly ReaderRequest[]): string {
  if (requests.length === 0) {
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>Вы ещё не отправляли заявки</strong><p>Перейдите в каталог, чтобы найти книгу для чтения.</p><a class="text-button" href="/">Перейти в каталог</a></div>`;
  }

  return `<div class="request-table">
    <div class="request-table-head"><span>Заявка</span><span>Статус</span></div>
    <ul class="request-grid">${requests
      .map((request) => {
        const status =
          request.status === "accepted"
            ? "Согласована"
            : request.status === "rejected"
              ? "Отклонена"
              : "На рассмотрении";
        const numericId = Number.parseInt(request.id, 10);
        const coverVariant = Number.isSafeInteger(numericId)
          ? Math.abs(numericId) % 6
          : 0;
        return `<li><div class="request-book cover-${coverVariant}" aria-hidden="true">▤</div><div class="request-info"><strong>${escapeHtml(request.message)}</strong></div><span class="request-status" data-status="${escapeHtml(request.status)}">${status}</span></li>`;
      })
      .join("")}</ul>
  </div>`;
}

async function requestsPage(
  options: ReaderRequestsRouteOptions,
  authorId: string,
  sessionToken: string,
  error?: string,
): Promise<string> {
  const result = await options.database.query<ReaderRequest>(
    `SELECT id, message, status, created_at
     FROM requests
     WHERE author_id = $1
     ORDER BY created_at DESC, id DESC`,
    [authorId],
  );
  const template = await readFile(templatePath, "utf8");
  const populatedTemplate = template.replace(
    "{{requests}}",
    requestListMarkup(result.rows),
  );
  return renderApplicationPage(
    populatedTemplate,
    {
      csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
      error: error ?? "",
    },
    "reader",
    "my-requests",
  );
}

export function registerReaderRequestsRoutes(
  app: FastifyInstance,
  options: ReaderRequestsRouteOptions,
): void {
  app.get("/my-requests", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const reader = requireRole(access.user, "reader");
    if (isHttpError(reader)) {
      return deny(reply, reader);
    }

    reply.type("text/html; charset=utf-8");
    return requestsPage(options, reader.id, access.sessionToken);
  });

  app.post<{ Body: RequestBody }>("/my-requests", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return deny(reply, access);
    }

    const reader = requireRole(access.user, "reader");
    if (isHttpError(reader)) {
      return deny(reply, reader);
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

    const message = request.body?.message;
    if (typeof message !== "string" || message.trim().length === 0) {
      reply.code(400).type("text/html; charset=utf-8");
      return requestsPage(
        options,
        reader.id,
        access.sessionToken,
        "Введите название книги или автора.",
      );
    }

    await options.database.query(
      "INSERT INTO requests (author_id, message) VALUES ($1, $2)",
      [reader.id, message.trim()],
    );
    return reply.code(303).redirect("/my-requests");
  });
}
