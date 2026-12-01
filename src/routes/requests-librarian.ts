import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { escapeHtml } from "../views.js";
import { renderApplicationPage } from "../page.js";

type RequestStatus = "pending" | "in_progress" | "rejected" | "fulfilled";
type RequestView = "pending" | "in_progress" | "closed";
type RequestDecision = "accept" | "reject" | "fulfill";

type LibrarianRequest = {
  id: string;
  message: string;
  status: RequestStatus;
  book_id: string | null;
  book_title: string | null;
};

type CatalogBook = {
  id: string;
  title: string;
};

type RequestBody = {
  book_id?: unknown;
};

type RequestStatusRow = {
  status: RequestStatus;
  book_id: string | null;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/requests.html",
);

export type LibrarianRequestsRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

function statusLabel(status: RequestStatus): string {
  switch (status) {
    case "pending":
      return "На рассмотрении";
    case "in_progress":
      return "В работе";
    case "rejected":
      return "Отклонена";
    case "fulfilled":
      return "Выполнена";
  }
}

function emptyListMarkup(view: RequestView): string {
  const content =
    view === "pending"
      ? ["Новых заявок нет", "Новые запросы читателей появятся здесь."]
      : view === "in_progress"
        ? ["Заявок в работе пока нет", "Принятые заявки появятся в этом списке."]
        : ["История заявок пуста", "Завершённые и отклонённые заявки появятся здесь."];

  return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>${content[0]}</strong><p>${content[1]}</p></div>`;
}

function fulfillmentForm(
  requestId: string,
  csrfToken: string,
  books: readonly CatalogBook[],
): string {
  const id = `book-${escapeHtml(requestId)}`;
  const disabled = books.length === 0;
  const options = books
    .map(
      (book) =>
        `<option value="${escapeHtml(book.id)}">${escapeHtml(book.title)}</option>`,
    )
    .join("");

  return `<form class="fulfillment-form" method="post" action="/requests/${escapeHtml(requestId)}/fulfill">
    <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
    <label class="sr-only" for="${id}">Выберите книгу из каталога</label>
    <select id="${id}" name="book_id" required${disabled ? " disabled" : ""}>
      <option value="">Выберите книгу</option>${options}
    </select>
    <button class="decision-button accept" type="submit"${disabled ? " disabled" : ""}>Отправить ссылку</button>
    ${disabled ? '<span class="request-help">Сначала добавьте книгу в каталог.</span>' : ""}
  </form>`;
}

function requestListMarkup(
  requests: readonly LibrarianRequest[],
  view: RequestView,
  csrfToken: string,
  books: readonly CatalogBook[],
): string {
  if (requests.length === 0) {
    return emptyListMarkup(view);
  }

  return `<div class="request-table">
    <div class="request-table-head"><span>Заявка</span><span>${view === "pending" ? "Действие" : view === "in_progress" ? "Завершение" : "Статус"}</span></div>
    <ul class="request-grid moderation-list moderation-${view}">${requests
      .map((request) => {
        const numericId = Number.parseInt(request.id, 10);
        const coverVariant = Number.isSafeInteger(numericId)
          ? Math.abs(numericId) % 6
          : 0;
        const closedBook =
          request.status === "fulfilled" && request.book_id && request.book_title
            ? `<a class="request-book-link" href="/books/${escapeHtml(request.book_id)}">${escapeHtml(request.book_title)}</a>`
            : "";
        const actions =
          view === "pending"
            ? `<div class="request-actions">
                <form method="post" action="/requests/${escapeHtml(request.id)}/accept">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button class="decision-button accept" type="submit">Принять в работу</button>
                </form>
                <form method="post" action="/requests/${escapeHtml(request.id)}/reject">
                  <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
                  <button class="decision-button reject" type="submit">Отклонить</button>
                </form>
              </div>`
            : view === "in_progress"
              ? fulfillmentForm(request.id, csrfToken, books)
              : `<div class="request-closed"><span class="request-status" data-status="${escapeHtml(request.status)}">${statusLabel(request.status)}</span>${closedBook}</div>`;
        return `<li>
          <div class="request-book cover-${coverVariant}" aria-hidden="true">▤</div>
          <div class="request-info"><span class="request-status" data-status="${escapeHtml(request.status)}">${statusLabel(request.status)}</span><p class="request-message">${escapeHtml(request.message)}</p></div>
          ${actions}
        </li>`;
      })
      .join("")}</ul>
  </div>`;
}

function normalizeView(value: string | undefined): RequestView {
  if (value === "in_progress" || value === "closed") {
    return value;
  }
  return "pending";
}

async function requestsPage(
  options: LibrarianRequestsRouteOptions,
  sessionToken: string,
  view: RequestView,
): Promise<string> {
  const requestQuery =
    view === "pending"
      ? `SELECT requests.id, requests.message, requests.status,
                requests.book_id, books.title AS book_title
         FROM requests
         LEFT JOIN books ON books.id = requests.book_id
         WHERE requests.status = 'pending'
         ORDER BY requests.created_at ASC, requests.id ASC`
      : view === "in_progress"
        ? `SELECT requests.id, requests.message, requests.status,
                  requests.book_id, books.title AS book_title
           FROM requests
           LEFT JOIN books ON books.id = requests.book_id
           WHERE requests.status = 'in_progress'
           ORDER BY requests.created_at ASC, requests.id ASC`
        : `SELECT requests.id, requests.message, requests.status,
                  requests.book_id, books.title AS book_title
           FROM requests
           LEFT JOIN books ON books.id = requests.book_id
           WHERE requests.status IN ('rejected', 'fulfilled')
           ORDER BY requests.created_at DESC, requests.id DESC`;
  const [result, catalog] = await Promise.all([
    options.database.query<LibrarianRequest>(requestQuery),
    options.database.query<CatalogBook>(
      "SELECT id, title FROM books ORDER BY title ASC, id ASC",
    ),
  ]);
  const template = await readFile(templatePath, "utf8");
  const populatedTemplate = template.replace(
    "{{requests}}",
    requestListMarkup(
      result.rows,
      view,
      csrfTokenForSession(sessionToken, options.sessionSecret),
      catalog.rows,
    ),
  );
  const selected = (tab: RequestView) => ({
    className: tab === view ? "active" : "",
    current: tab === view ? "page" : "false",
  });
  const pending = selected("pending");
  const inProgress = selected("in_progress");
  const closed = selected("closed");
  const heading =
    view === "pending"
      ? "Новые заявки"
      : view === "in_progress"
        ? "В работе"
        : "История заявок";
  const eyebrow =
    view === "pending"
      ? "Очередь на рассмотрение"
      : view === "in_progress"
        ? "Принятые в работу"
        : "История решений";

  return renderApplicationPage(
    populatedTemplate,
    {
      requestHeading: heading,
      requestEyebrow: eyebrow,
      pendingClass: pending.className,
      pendingCurrent: pending.current,
      inProgressClass: inProgress.className,
      inProgressCurrent: inProgress.current,
      closedClass: closed.className,
      closedCurrent: closed.current,
    },
    "librarian",
    "requests",
  );
}

export function registerLibrarianRequestsRoutes(
  app: FastifyInstance,
  options: LibrarianRequestsRouteOptions,
): void {
  app.get<{ Querystring: { status?: string } }>(
    "/requests",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }

      const librarian = requireRole(access.user, "librarian");
      if (isHttpError(librarian)) {
        return deny(reply, librarian);
      }

      reply.type("text/html; charset=utf-8");
      return requestsPage(
        options,
        access.sessionToken,
        normalizeView(request.query.status),
      );
    },
  );

  app.post<{
    Params: { requestId: string; decision: string };
    Body: RequestBody;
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
    if (
      !/^\d+$/.test(requestId) ||
      !["accept", "reject", "fulfill"].includes(decision)
    ) {
      return reply.code(404).send({ error: "Not found" });
    }

    if (decision === "fulfill") {
      const bookId = request.body?.book_id;
      if (typeof bookId !== "string" || !/^\d+$/.test(bookId)) {
        return reply.code(400).send({ error: "A catalog book is required" });
      }

      const fulfilled = await options.database.query(
        `UPDATE requests
         SET status = 'fulfilled', book_id = $2
         WHERE id = $1 AND status = 'in_progress'
           AND EXISTS (SELECT 1 FROM books WHERE id = $2)
         RETURNING id`,
        [requestId, bookId],
      );
      if (fulfilled.rowCount === 1) {
        return reply.code(303).redirect("/requests?status=closed");
      }

      const book = await options.database.query<{ id: string }>(
        "SELECT id FROM books WHERE id = $1",
        [bookId],
      );
      if (book.rowCount !== 1) {
        return reply.code(404).send({ error: "Catalog book not found" });
      }

      const current = await options.database.query<RequestStatusRow>(
        "SELECT status, book_id FROM requests WHERE id = $1",
        [requestId],
      );
      if (current.rowCount !== 1) {
        return reply.code(404).send({ error: "Not found" });
      }
      if (
        current.rows[0].status === "fulfilled" &&
        current.rows[0].book_id === bookId
      ) {
        return reply.code(303).redirect("/requests?status=closed");
      }
      return reply
        .code(409)
        .type("text/plain; charset=utf-8")
        .send("This request is not in progress.");
    }

    const status: "in_progress" | "rejected" =
      decision === "accept" ? "in_progress" : "rejected";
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
      "SELECT status, book_id FROM requests WHERE id = $1",
      [requestId],
    );
    if (current.rowCount !== 1) {
      return reply.code(404).send({ error: "Not found" });
    }

    if (current.rows[0].status === status) {
      return reply.code(303).redirect("/requests");
    }

    const statusText = current.rows[0].status.replace("_", " ");
    return reply
      .code(409)
      .type("text/plain; charset=utf-8")
      .send(`This request is already ${statusText}.`);
  });
}
