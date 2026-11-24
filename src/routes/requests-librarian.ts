import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { escapeHtml, renderTemplate } from "../views.js";

type RequestStatus = "pending" | "accepted" | "rejected";
type RequestDecision = "accept" | "reject";

type LibrarianRequest = {
  id: string;
  message: string;
};

type RequestStatusRow = {
  status: RequestStatus;
};

export type LibrarianRequestsRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

function requestListMarkup(
  requests: readonly LibrarianRequest[],
  csrfToken: string,
): string {
  if (requests.length === 0) {
    return `<p class="empty">No pending requests.</p>`;
  }

  return `<ul>${requests
    .map(
      (request) => `<li>
        <p>${escapeHtml(request.message)}</p>
        <form method="post" action="/requests/${escapeHtml(request.id)}/accept">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          <button type="submit">Accept</button>
        </form>
        <form method="post" action="/requests/${escapeHtml(request.id)}/reject">
          <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
          <button type="submit">Reject</button>
        </form>
      </li>`,
    )
    .join("")}</ul>`;
}

async function requestsPage(
  options: LibrarianRequestsRouteOptions,
  sessionToken: string,
  error?: string,
): Promise<string> {
  const result = await options.database.query<LibrarianRequest>(
    `SELECT id, message
     FROM requests
     WHERE status = 'pending'
     ORDER BY created_at ASC, id ASC`,
  );
  const template = await readFile(
    path.resolve(process.cwd(), "views/requests.html"),
    "utf8",
  );
  const populatedTemplate = template.replace(
    "{{requests}}",
    requestListMarkup(
      result.rows,
      csrfTokenForSession(sessionToken, options.sessionSecret),
    ),
  );
  return renderTemplate(populatedTemplate, { error: error ?? "" });
}

export function registerLibrarianRequestsRoutes(
  app: FastifyInstance,
  options: LibrarianRequestsRouteOptions,
): void {
  app.get("/requests", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return deny(reply, access);
    }

    const librarian = requireRole(access.user, "librarian");
    if (isHttpError(librarian)) {
      return deny(reply, librarian);
    }

    reply.type("text/html; charset=utf-8");
    return requestsPage(options, access.sessionToken);
  });

  app.post<{
    Params: { requestId: string; decision: string };
  }>("/requests/:requestId/:decision", async (request, reply) => {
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

    const { requestId, decision } = request.params;
    if (!/^\d+$/.test(requestId) || !["accept", "reject"].includes(decision)) {
      return reply.code(404).send({ error: "Not found" });
    }

    const status: Exclude<RequestStatus, "pending"> =
      decision === "accept" ? "accepted" : "rejected";
    const updated = await options.database.query(
      `UPDATE requests
       SET status = $2
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [requestId, status],
    );
    if (updated.rowCount === 1) {
      return reply.code(303).redirect("/requests");
    }

    const current = await options.database.query<RequestStatusRow>(
      "SELECT status FROM requests WHERE id = $1",
      [requestId],
    );
    if (current.rowCount !== 1) {
      return reply.code(404).send({ error: "Not found" });
    }

    if (current.rows[0].status === status) {
      return reply.code(303).redirect("/requests");
    }

    return reply
      .code(409)
      .type("text/plain; charset=utf-8")
      .send(`This request has already been ${current.rows[0].status}.`);
  });
}
