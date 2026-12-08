import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Queryable } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { escapeHtml, renderTemplate } from "../views.js";

type GroupBooksDatabase = Queryable & {
  connect?: Pool["connect"];
};

type GroupBooksOptions = {
  database: GroupBooksDatabase;
  sessionSecret: string;
};

type PickerGroup = {
  id: string;
  name: string;
  member: boolean;
};

type GroupOwner = {
  id: string;
  owner_id: string;
};

const pickerTemplatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/group-picker.html",
);

function normalizeId(value: string): string | null {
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

function csrfError(
  request: FastifyRequest,
  sessionToken: string,
  secret: string,
) {
  const tokenHeader = request.headers["x-csrf-token"];
  return rejectCookieMutation(
    {
      method: request.method,
      headers: {
        "x-csrf-token": typeof tokenHeader === "string" ? tokenHeader : undefined,
      },
      body: request.body,
    },
    sessionToken,
    secret,
  );
}

function groupItems(
  groups: readonly PickerGroup[],
  bookId: string,
): string {
  if (groups.length === 0) {
    return `<p class="group-picker-empty">Создайте первую группу с этой книгой или пустую группу в разделе «Мои группы».</p>`;
  }

  return `<ul class="group-picker-list">${groups
    .map((group) => {
      const addUrl = `/my-groups/${escapeHtml(group.id)}/books/${escapeHtml(bookId)}/add`;
      const removeUrl = `/my-groups/${escapeHtml(group.id)}/books/${escapeHtml(bookId)}/remove`;
      const memberText = group.member ? "✓ Книга в группе" : "Книги пока нет";
      const actionLabel = group.member ? "Убрать" : "Добавить";
      return `<li class="group-picker-item" data-group-picker-item>
        <div class="group-picker-info">
          <strong>${escapeHtml(group.name)}</strong>
          <span data-group-membership-status>${memberText}</span>
        </div>
        <button class="group-membership-button${group.member ? " is-member" : ""}" type="button" data-group-membership-action data-add-url="${addUrl}" data-remove-url="${removeUrl}" aria-pressed="${group.member}">${actionLabel}</button>
      </li>`;
    })
    .join("")}</ul>`;
}

export async function renderGroupPicker(
  options: GroupBooksOptions,
  ownerId: string,
  sessionToken: string,
  bookId: string,
  bookTitle: string,
): Promise<string> {
  const result = await options.database.query<PickerGroup>(
    `SELECT groups.id, groups.name,
            (group_books.book_id IS NOT NULL) AS member
     FROM groups
     LEFT JOIN group_books
       ON group_books.group_id = groups.id
      AND group_books.book_id = $1
     WHERE groups.owner_id = $2
     ORDER BY groups.created_at DESC, groups.id DESC`,
    [bookId, ownerId],
  );
  const template = await readFile(pickerTemplatePath, "utf8");
  const groups = groupItems(result.rows, bookId);
  const firstGroupForm =
    result.rows.length === 0
      ? `<section class="group-picker-create">
          <h3>Создать первую группу</h3>
          <p>Эта книга сразу появится в ней.</p>
          <form class="group-form" method="post" action="/my-groups/from-book">
            <input type="hidden" name="_csrf" value="${escapeHtml(csrfTokenForSession(sessionToken, options.sessionSecret))}">
            <input type="hidden" name="book_id" value="${escapeHtml(bookId)}">
            <label for="picker-first-group-name">Название</label>
            <input id="picker-first-group-name" name="name" type="text" maxlength="100" required>
            <label for="picker-first-group-description">Описание <span class="form-help">(необязательно)</span></label>
            <textarea id="picker-first-group-description" name="description" rows="3" maxlength="1000"></textarea>
            <button class="primary-button" type="submit">Создать группу с этой книгой</button>
          </form>
        </section>`
      : "";

  const placeholder = "__PICKER_GROUPS__";
  const emptyPlaceholder = "__PICKER_EMPTY__";
  const populated = renderTemplate(
    template.replace("{{groups}}", placeholder).replace("{{createFirst}}", emptyPlaceholder),
    {
      bookTitle,
      groupCount: String(result.rows.length),
      csrfToken: csrfTokenForSession(sessionToken, options.sessionSecret),
    },
  );
  return populated
    .replace(placeholder, groups)
    .replace(emptyPlaceholder, firstGroupForm);
}

function respondsWithJson(request: FastifyRequest): boolean {
  return request.headers.accept?.includes("application/json") ?? false;
}

export function registerGroupBooksRoutes(
  app: FastifyInstance,
  options: GroupBooksOptions,
): void {
  app.get<{ Params: { bookId: string } }>(
    "/my-groups/picker/:bookId",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.code(access.status).send({ error: access.error });
      }
      const reader = requireRole(access.user, "reader");
      if (isHttpError(reader)) {
        return deny(reply, reader);
      }
      const bookId = normalizeId(request.params.bookId);
      if (!bookId) {
        return reply.code(404).send({ error: "Book not found" });
      }
      const book = await options.database.query<{ id: string; title: string }>(
        "SELECT id, title FROM books WHERE id = $1",
        [bookId],
      );
      if (!book.rows[0]) {
        return reply.code(404).send({ error: "Book not found" });
      }
      reply.type("text/html; charset=utf-8");
      return renderGroupPicker(
        options,
        reader.id,
        access.sessionToken,
        bookId,
        book.rows[0].title,
      );
    },
  );

  app.post<{
    Params: { groupId: string; bookId: string; action: "add" | "remove" };
  }>(
    "/my-groups/:groupId/books/:bookId/:action",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return deny(reply, access);
      }
      const reader = requireRole(access.user, "reader");
      if (isHttpError(reader)) {
        return deny(reply, reader);
      }
      const csrf = csrfError(request, access.sessionToken, options.sessionSecret);
      if (csrf) {
        return deny(reply, csrf);
      }

      const groupId = normalizeId(request.params.groupId);
      const bookId = normalizeId(request.params.bookId);
      const action = request.params.action;
      if (!groupId || !bookId || !["add", "remove"].includes(action)) {
        return reply.code(404).send({ error: "Not found" });
      }
      if (!options.database.connect) {
        throw new Error("Group membership updates require a transactional database pool");
      }

      const client = await options.database.connect();
      let outcome: { status: 403 | 404 | 200; member?: boolean } = {
        status: 404,
      };
      try {
        await client.query("BEGIN");
        const groupResult = await client.query<GroupOwner>(
          "SELECT id, owner_id FROM groups WHERE id = $1 FOR UPDATE",
          [groupId],
        );
        const group = groupResult.rows[0];
        if (!group) {
          await client.query("ROLLBACK");
          outcome = { status: 404 };
        } else if (group.owner_id !== reader.id) {
          await client.query("ROLLBACK");
          outcome = { status: 403 };
        } else {
          const book = await client.query<{ id: string }>(
            "SELECT id FROM books WHERE id = $1",
            [bookId],
          );
          if (!book.rows[0]) {
            await client.query("ROLLBACK");
            outcome = { status: 404 };
          } else if (action === "add") {
            await client.query(
              `INSERT INTO group_books (group_id, book_id)
               VALUES ($1, $2)
               ON CONFLICT (group_id, book_id) DO NOTHING`,
              [groupId, bookId],
            );
            await client.query("COMMIT");
            outcome = { status: 200, member: true };
          } else {
            await client.query(
              "DELETE FROM group_books WHERE group_id = $1 AND book_id = $2",
              [groupId, bookId],
            );
            await client.query("COMMIT");
            outcome = { status: 200, member: false };
          }
        }
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }

      if (outcome.status !== 200) {
        if (respondsWithJson(request)) {
          return reply.code(outcome.status).send({
            error: outcome.status === 403 ? "Forbidden" : "Not found",
          });
        }
        return reply.code(outcome.status).send(
          outcome.status === 403 ? "Forbidden" : "Not found",
        );
      }
      if (respondsWithJson(request)) {
        return reply.send({
          groupId,
          bookId,
          member: outcome.member,
        });
      }
      return reply.code(303).redirect(`/my-groups/${groupId}`);
    },
  );
}
