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

type RequestBody = {
  book_id?: unknown;
};

type RequestStatusRow = {
  status: RequestStatus;
  book_id: string | null;
};

type BookSearchParams = {
  requestId?: string;
  bookQuery?: string;
};

type BookSearch = {
  requestId: string;
  query: string;
  books: readonly { id: string; title: string }[];
};

const bookSearchLabel = "Название или ID запрашиваемой книги";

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

function normalizeBookId(value: string): string | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }

  const normalized = value.replace(/^0+/, "");
  if (
    normalized.length === 0 ||
    normalized.length > 19 ||
    (normalized.length === 19 && normalized > "9223372036854775807")
  ) {
    return null;
  }
  return normalized;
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

async function findRequestedBooks(
  database: Queryable,
  query: string,
): Promise<BookSearch["books"]> {
  if (!query) {
    return [];
  }
  const { rows } = await database.query<{ id: string; title: string }>(
    `SELECT id, title FROM books
     WHERE id = $2::bigint OR strpos(lower(title), lower($1)) > 0
     ORDER BY (id = $2::bigint) DESC NULLS LAST, lower(title), id
     LIMIT 12`,
    [query, normalizeBookId(query.replace(/^#/, ""))],
  );
  return rows;
}

function fulfillmentControls(
  requestId: string,
  csrfToken: string,
  search?: BookSearch,
): string {
  const safeRequestId = escapeHtml(requestId);
  const books = search?.books ?? [];
  const options = books.map(({ id, title }) =>
    `<option value="${escapeHtml(id)}">${escapeHtml(title)} · ID ${escapeHtml(id)}</option>`,
  ).join("");
  const prompt = books.length > 1 ? '<option value="">Выберите книгу</option>' : "";
  const message = search && books.length === 0
    ? search.query ? "Книги не найдены." : "Введите название или ID книги."
    : "";

  return `<div class="fulfillment-picker" data-book-picker>
    <form class="fulfillment-form" method="get" action="/requests#request-${safeRequestId}">
      <input type="hidden" name="status" value="in_progress">
      <input type="hidden" name="requestId" value="${safeRequestId}">
      <div class="fulfillment-search">
        <input class="fulfillment-input" type="search" name="bookQuery" required autocomplete="off"
          aria-label="${bookSearchLabel}" placeholder="${bookSearchLabel}" value="${escapeHtml(search?.query ?? "")}">
        <div class="fulfillment-options" id="book-options-${safeRequestId}" role="listbox" aria-label="Найденные книги" hidden></div>
      </div>
      <button class="decision-button reject" type="submit">Найти</button>
    </form>
    <p class="form-help" role="status">${message}</p>
    <form class="fulfillment-form" method="post" action="/requests/${safeRequestId}/fulfill"${books.length === 0 ? " hidden" : ""}>
      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
      <select class="fulfillment-input" name="book_id" aria-label="Книга для отправки" required>${prompt}${options}</select>
      <button class="decision-button accept" type="submit">Отправить ссылку</button>
    </form>
  </div>`;
}

function requestListMarkup(
  requests: readonly LibrarianRequest[],
  view: RequestView,
  csrfToken: string,
  search?: BookSearch,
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
              ? fulfillmentControls(request.id, csrfToken, search?.requestId === request.id ? search : undefined)
              : `<div class="request-closed"><span class="request-status" data-status="${escapeHtml(request.status)}">${statusLabel(request.status)}</span>${closedBook}</div>`;
        return `<li id="request-${escapeHtml(request.id)}">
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
  searchParams: BookSearchParams,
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
  const result = await options.database.query<LibrarianRequest>(requestQuery);
  const selectedRequest = view === "in_progress" && typeof searchParams.bookQuery === "string"
    ? result.rows.find(({ id }) => id === searchParams.requestId)
    : undefined;
  const query = selectedRequest ? searchParams.bookQuery?.trim() ?? "" : "";
  const search = selectedRequest
    ? { requestId: selectedRequest.id, query, books: await findRequestedBooks(options.database, query) }
    : undefined;
  const template = await readFile(templatePath, "utf8");
  const requestListPlaceholder = "<!-- request-list -->";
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
    template.replace("{{requests}}", requestListPlaceholder),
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
  ).replace(
    requestListPlaceholder,
    () => requestListMarkup(
      result.rows,
      view,
      csrfTokenForSession(sessionToken, options.sessionSecret),
      search,
    ),
  );
}

export function registerLibrarianRequestsRoutes(
  app: FastifyInstance,
  options: LibrarianRequestsRouteOptions,
): void {
  app.get<{ Querystring: { q?: string } }>("/requests/books", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return deny(reply, access);
    }
    const librarian = requireRole(access.user, "librarian");
    if (isHttpError(librarian)) {
      return deny(reply, librarian);
    }

    const query = typeof request.query.q === "string" ? request.query.q.trim() : "";
    reply.header("Cache-Control", "no-store");
    return findRequestedBooks(options.database, query);
  });

  app.get<{ Querystring: BookSearchParams & { status?: string } }>(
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
        request.query,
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
      const submittedBookId = request.body?.book_id;
      const bookId =
        typeof submittedBookId === "string"
          ? normalizeBookId(submittedBookId)
          : null;
      if (!bookId) {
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
