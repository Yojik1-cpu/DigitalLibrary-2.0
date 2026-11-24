import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { escapeHtml, renderTemplate } from "../views.js";

type ReaderRequest = {
  id: string;
  message: string;
  status: "pending" | "accepted" | "rejected";
};

type RequestBody = {
  message?: unknown;
};

export type ReaderRequestsRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

function requestListMarkup(requests: readonly ReaderRequest[]): string {
  if (requests.length === 0) {
    return `<p class="empty">No requests yet.</p>`;
  }

  return `<ul>${requests
    .map(
      (request) =>
        `<li><strong>${escapeHtml(request.status)}</strong><p>${escapeHtml(request.message)}</p></li>`,
    )
    .join("")}</ul>`;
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
  const template = await readFile(
    path.resolve(process.cwd(), "views/my-requests.html"),
    "utf8",
  );
  const populatedTemplate = template.replace(
    "{{requests}}",
    requestListMarkup(result.rows),
  );
  return renderTemplate(populatedTemplate, {
    csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
    error: error ?? "",
  });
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
        "A request message is required.",
      );
    }

    await options.database.query(
      "INSERT INTO requests (author_id, message) VALUES ($1, $2)",
      [reader.id, message.trim()],
    );
    return reply.code(303).redirect("/my-requests");
  });
}
