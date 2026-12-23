import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Queryable, Role } from "../auth.js";
import { deny, isHttpError, requireRole, requireUser } from "../http/access.js";
import { csrfTokenForSession, rejectCookieMutation } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";
import { escapeHtml } from "../views.js";
import { bookmarkListMarkup, listBookmarks } from "./bookmark-lists.js";
import { requireBookmarkReader, validBookmarkId } from "./bookmarks.js";

type GroupsDatabase = Queryable & {
  connect?: Pool["connect"];
};

type GroupsRouteOptions = {
  database: GroupsDatabase;
  sessionSecret: string;
};

type GroupRow = {
  id: string;
  owner_id: string;
  name: string;
  description: string;
};

type GroupListRow = GroupRow & {
  book_count: string;
};

type GroupBookRow = {
  id: string;
  title: string;
  author: string | null;
};

type GroupFields = {
  name: string;
  description: string;
};

type ParsedGroupForm =
  | { ok: true; fields: GroupFields; name: string; description: string }
  | { ok: false; fields: GroupFields; message: string };

const emptyFields: GroupFields = { name: "", description: "" };
const MAX_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 1000;

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/groups.html",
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

function parseGroupForm(body: unknown): ParsedGroupForm {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      fields: emptyFields,
      message: "Проверьте заполнение формы.",
    };
  }

  const record = body as Record<string, unknown>;
  if (
    typeof record.name !== "string" ||
    typeof record.description !== "string"
  ) {
    return {
      ok: false,
      fields: emptyFields,
      message: "Проверьте заполнение формы.",
    };
  }
  const fields = { name: record.name, description: record.description };
  if (fields.name.includes("\0") || fields.description.includes("\0")) {
    return {
      ok: false,
      fields,
      message: "Поля не должны содержать нулевой символ.",
    };
  }

  const name = fields.name.trim();
  const description = fields.description.trim();
  if (!name) {
    return { ok: false, fields, message: "Укажите название группы." };
  }
  if (name.length > MAX_NAME_LENGTH) {
    return {
      ok: false,
      fields,
      message: `Название группы должно быть не длиннее ${MAX_NAME_LENGTH} символов.`,
    };
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      fields,
      message: `Описание должно быть не длиннее ${MAX_DESCRIPTION_LENGTH} символов.`,
    };
  }

  return { ok: true, fields, name, description };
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

async function page(
  content: string,
  role: Role,
  activeRoute: "my-groups" = "my-groups",
): Promise<string> {
  const template = await readFile(templatePath, "utf8");
  return renderApplicationPage(
    template.replace("{{content}}", "__GROUPS_CONTENT__"),
    {},
    role,
    activeRoute,
  ).replace("__GROUPS_CONTENT__", content);
}

function groupForm(
  action: string,
  csrfToken: string,
  fields: GroupFields,
  error = "",
  submitLabel = "Создать",
): string {
  return `<section class="group-panel">
    ${submitLabel === "Сохранить изменения" ? "<h2>Название и описание</h2>" : ""}
    ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
    <form class="group-form" method="post" action="${escapeHtml(action)}">
      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
      <label for="group-name">Название</label>
      <input id="group-name" name="name" type="text" maxlength="${MAX_NAME_LENGTH}" required value="${escapeHtml(fields.name)}">
      <label for="group-description">Описание <span class="form-help">(необязательно)</span></label>
      <textarea id="group-description" name="description" rows="4" maxlength="${MAX_DESCRIPTION_LENGTH}">${escapeHtml(fields.description)}</textarea>
      <div class="form-actions"><button class="primary-button" type="submit">${submitLabel}</button></div>
    </form>
  </section>`;
}

function heading(title: string, description = ""): string {
  return `<section class="page-heading"><div><p class="eyebrow">Личный раздел</p><h1>${escapeHtml(title)}</h1>${description ? `<p class="page-description">${escapeHtml(description)}</p>` : ""}</div></section>`;
}

function groupListMarkup(groups: readonly GroupListRow[]): string {
  if (groups.length === 0) {
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>У вас пока нет групп</strong><p>Создайте пустую группу или начните с первой книги из каталога.</p></div>`;
  }
  return `<ul class="group-grid">${groups
    .map(
      (group) => `<li class="group-card">
        <a class="group-card-link" href="/my-groups/${escapeHtml(group.id)}"><strong>${escapeHtml(group.name)}</strong></a>
        ${group.description ? `<p>${escapeHtml(group.description)}</p>` : ""}
        <span>${escapeHtml(group.book_count)} книг</span>
      </li>`,
    )
    .join("")}</ul>`;
}

function bookListMarkup(
  books: readonly GroupBookRow[],
  groupId: string,
  csrfToken: string,
): string {
  if (books.length === 0) {
    return `<div class="empty-state"><span class="empty-icon" aria-hidden="true">□</span><strong>В группе пока нет книг</strong><p>Добавьте книгу из каталога или с её карточки.</p><a class="text-button" href="/">Перейти в каталог</a></div>`;
  }
  return `<ul class="group-book-list">${books
    .map((book) => {
      const variant = Number.parseInt(book.id, 10) % 6;
      return `<li><a class="book-cover cover-${variant}" href="/books/${escapeHtml(book.id)}?groupId=${escapeHtml(groupId)}"><span>${escapeHtml(book.title)}</span></a><div><a class="book-title" href="/books/${escapeHtml(book.id)}?groupId=${escapeHtml(groupId)}">${escapeHtml(book.title)}</a>${book.author ? `<p class="book-meta">${escapeHtml(book.author)}</p>` : ""}<form method="post" action="/my-groups/${escapeHtml(groupId)}/books/${escapeHtml(book.id)}/remove"><input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}"><button class="group-book-remove" type="submit">Убрать из группы</button></form></div></li>`;
    })
    .join("")}</ul>`;
}

async function findGroup(
  options: GroupsRouteOptions,
  groupId: string,
): Promise<GroupRow | null> {
  const result = await options.database.query<GroupRow>(
    `SELECT id, owner_id, name, description
     FROM groups
     WHERE id = $1`,
    [groupId],
  );
  return result.rows[0] ?? null;
}

async function renderGroupsPage(
  options: GroupsRouteOptions,
  ownerId: string,
  sessionToken: string,
  role: Role,
  error = "",
  fields = emptyFields,
): Promise<string> {
  const groups = await options.database.query<GroupListRow>(
    `SELECT groups.id, groups.owner_id, groups.name, groups.description,
            count(group_books.book_id)::text AS book_count
     FROM groups
     LEFT JOIN group_books ON group_books.group_id = groups.id
     WHERE groups.owner_id = $1
     GROUP BY groups.id
     ORDER BY groups.created_at DESC, groups.id DESC`,
    [ownerId],
  );
  const csrfToken = csrfTokenForSession(sessionToken, options.sessionSecret);
  const content = `${heading("Мои группы", "Личные подборки книг, которые видны только вам.")}
    <details class="group-create"${error ? " open" : ""}>
      <summary class="primary-button">Создать группу</summary>
      ${groupForm("/my-groups", csrfToken, fields, error)}
    </details>
    <section class="group-list-section" aria-label="Ваши группы">${groupListMarkup(groups.rows)}</section>`;
  return page(content, role);
}

async function renderEditPage(
  options: GroupsRouteOptions,
  group: GroupRow,
  sessionToken: string,
  role: Role,
  fields: GroupFields,
  error = "",
): Promise<string> {
  const content = `${heading("Редактировать группу")}
    <a class="text-button group-back" href="/my-groups/${escapeHtml(group.id)}">Вернуться к группе</a>
    ${groupForm(`/my-groups/${escapeHtml(group.id)}/edit`, csrfTokenForSession(sessionToken, options.sessionSecret), fields, error, "Сохранить изменения")}`;
  return page(content, role);
}

async function renderGroupDetail(
  options: GroupsRouteOptions,
  group: GroupRow,
  books: readonly GroupBookRow[],
  sessionToken: string,
  role: Role,
): Promise<string> {
  const csrfToken = csrfTokenForSession(sessionToken, options.sessionSecret);
  const bookmarks = await listBookmarks(options.database, group.owner_id, { groupId: group.id });
  const bookmarkPath = `/my-groups/${group.id}/bookmarks`;
  const content = `${heading(group.name, group.description)}
    <div class="group-actions">
      <a class="text-button" href="/my-groups">Все группы</a>
      <a class="text-button" href="/my-groups/${escapeHtml(group.id)}/edit">Изменить</a>
      <form method="post" action="/my-groups/${escapeHtml(group.id)}/delete" data-confirm="Удалить группу? Книги и закладки останутся в библиотеке.">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
        <button class="delete-book" type="submit">Удалить группу</button>
      </form>
    </div>
    <section class="group-book-section" aria-label="Книги в группе">${bookListMarkup(books, group.id, csrfToken)}</section>
    <section class="group-list-section" aria-labelledby="group-bookmarks-title">
      <h2 id="group-bookmarks-title">Закладки группы</h2>
      ${bookmarkListMarkup(bookmarks, bookmarkPath, csrfToken, group.id)}
    </section>`;
  return page(content, role);
}

async function ownedGroupOrDeny(
  options: GroupsRouteOptions,
  groupId: string,
  ownerId: string,
  reply: Parameters<typeof deny>[0],
): Promise<GroupRow | null> {
  const group = await findGroup(options, groupId);
  if (!group) {
    reply.code(404).type("text/html; charset=utf-8").send("Not found");
    return null;
  }
  if (group.owner_id !== ownerId) {
    deny(reply, { status: 403, error: "Forbidden" });
    return null;
  }
  return group;
}

async function createGroup(
  options: GroupsRouteOptions,
  ownerId: string,
  name: string,
  description: string,
  bookId?: string,
): Promise<{ id: string | null; created: boolean }> {
  if (!options.database.connect) {
    throw new Error("Group creation requires a transactional database pool");
  }
  const client = await options.database.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 2816))",
      [`personal-groups:${ownerId}`],
    );

    if (bookId) {
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM groups WHERE owner_id = $1 ORDER BY id LIMIT 1",
        [ownerId],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return { id: existing.rows[0].id, created: false };
      }

      const book = await client.query<{ id: string }>(
        "SELECT id FROM books WHERE id = $1",
        [bookId],
      );
      if (!book.rows[0]) {
        await client.query("ROLLBACK");
        return { id: null, created: false };
      }
    }

    const created = await client.query<{ id: string }>(
      `INSERT INTO groups (owner_id, name, description)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [ownerId, name, description],
    );
    const groupId = created.rows[0].id;
    if (bookId) {
      await client.query(
        "INSERT INTO group_books (group_id, book_id) VALUES ($1, $2)",
        [groupId, bookId],
      );
    }
    await client.query("COMMIT");
    return { id: groupId, created: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function registerGroupsRoutes(
  app: FastifyInstance,
  options: GroupsRouteOptions,
): void {
  app.post<{ Params: { groupId: string; bookmarkId: string } }>(
    "/my-groups/:groupId/bookmarks/:bookmarkId/remove-placement",
    async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const groupId = normalizeId(request.params.groupId);
      const { bookmarkId } = request.params;
      if (!groupId || !validBookmarkId(bookmarkId)) {
        return reply.code(404).send({ error: "Not found" });
      }
      const group = await ownedGroupOrDeny(options, groupId, access.user.id, reply);
      if (!group) return reply;
      await options.database.query(
        `DELETE FROM bookmark_placements AS placement USING bookmarks AS bm
         WHERE placement.bookmark_id = bm.id AND bm.id = $1 AND bm.reader_id = $2
           AND placement.group_id = $3`,
        [bookmarkId, access.user.id, group.id],
      );
      return reply.redirect(`/my-groups/${group.id}`, 303);
    },
  );
  app.get("/my-groups", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }
    const reader = requireRole(access.user, "reader");
    if (isHttpError(reader)) {
      return deny(reply, reader);
    }

    reply.type("text/html; charset=utf-8");
    return renderGroupsPage(options, reader.id, access.sessionToken, reader.role);
  });

  app.post<{ Body: unknown }>("/my-groups", async (request, reply) => {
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

    const form = parseGroupForm(request.body);
    if (!form.ok) {
      reply.code(400).type("text/html; charset=utf-8");
      return renderGroupsPage(
        options,
        reader.id,
        access.sessionToken,
        reader.role,
        form.message,
        form.fields,
      );
    }
    const created = await createGroup(
      options,
      reader.id,
      form.name,
      form.description,
    );
    if (!created.id) {
      throw new Error("Group creation did not return an ID");
    }
    return reply.code(303).redirect(`/my-groups/${created.id}`);
  });

  app.post<{ Body: unknown }>("/my-groups/from-book", async (request, reply) => {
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

    const form = parseGroupForm(request.body);
    const body = request.body as Record<string, unknown> | null;
    const bookId =
      typeof body?.book_id === "string" ? normalizeId(body.book_id) : null;
    if (!form.ok || !bookId) {
      return reply.code(400).type("text/html; charset=utf-8").send(
        await renderGroupsPage(
          options,
          reader.id,
          access.sessionToken,
          reader.role,
          form.ok ? "Выберите книгу из каталога." : form.message,
          form.fields,
        ),
      );
    }
    const created = await createGroup(
      options,
      reader.id,
      form.name,
      form.description,
      bookId,
    );
    if (!created.id) {
      return reply.code(404).type("text/html; charset=utf-8").send(
        await renderGroupsPage(
          options,
          reader.id,
          access.sessionToken,
          reader.role,
          "Книга не найдена в каталоге.",
          form.fields,
        ),
      );
    }
    return reply.code(303).redirect(
      `/books/${bookId}?${created.created ? "groupCreated" : "groupUpdated"}=1`,
    );
  });

  app.get<{ Params: { groupId: string } }>(
    "/my-groups/:groupId",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.redirect("/login");
      }
      const reader = requireRole(access.user, "reader");
      if (isHttpError(reader)) {
        return deny(reply, reader);
      }
      const groupId = normalizeId(request.params.groupId);
      if (!groupId) {
        return reply.code(404).type("text/html; charset=utf-8").send("Not found");
      }
      const group = await ownedGroupOrDeny(options, groupId, reader.id, reply);
      if (!group) {
        return reply;
      }
      const books = await options.database.query<GroupBookRow>(
        `SELECT books.id, books.title, books.author
         FROM group_books
         JOIN books ON books.id = group_books.book_id
         WHERE group_books.group_id = $1
         ORDER BY group_books.created_at ASC, books.title ASC, books.id ASC`,
        [group.id],
      );
      reply.type("text/html; charset=utf-8");
      return renderGroupDetail(
        options,
        group,
        books.rows,
        access.sessionToken,
        reader.role,
      );
    },
  );

  app.get<{ Params: { groupId: string } }>(
    "/my-groups/:groupId/edit",
    async (request, reply) => {
      const access = await requireUser(request, options);
      if (isHttpError(access)) {
        return reply.redirect("/login");
      }
      const reader = requireRole(access.user, "reader");
      if (isHttpError(reader)) {
        return deny(reply, reader);
      }
      const groupId = normalizeId(request.params.groupId);
      if (!groupId) {
        return reply.code(404).type("text/html; charset=utf-8").send("Not found");
      }
      const group = await ownedGroupOrDeny(options, groupId, reader.id, reply);
      if (!group) {
        return reply;
      }
      reply.type("text/html; charset=utf-8");
      return renderEditPage(
        options,
        group,
        access.sessionToken,
        reader.role,
        { name: group.name, description: group.description },
      );
    },
  );

  app.post<{
    Params: { groupId: string };
    Body: unknown;
  }>("/my-groups/:groupId/edit", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return deny(reply, access);
    }
    const reader = requireRole(access.user, "reader");
    if (isHttpError(reader)) {
      return deny(reply, reader);
    }
    const groupId = normalizeId(request.params.groupId);
    if (!groupId) {
      return reply.code(404).send({ error: "Not found" });
    }
    const group = await ownedGroupOrDeny(options, groupId, reader.id, reply);
    if (!group) {
      return reply;
    }
    const csrf = csrfError(request, access.sessionToken, options.sessionSecret);
    if (csrf) {
      return deny(reply, csrf);
    }
    const form = parseGroupForm(request.body);
    if (!form.ok) {
      reply.code(400).type("text/html; charset=utf-8");
      return renderEditPage(
        options,
        group,
        access.sessionToken,
        reader.role,
        form.fields,
        form.message,
      );
    }
    const updated = await options.database.query<{ id: string }>(
      `UPDATE groups
       SET name = $3, description = $4, updated_at = NOW()
       WHERE id = $1 AND owner_id = $2
       RETURNING id`,
      [group.id, reader.id, form.name, form.description],
    );
    if (updated.rowCount !== 1) {
      return reply.code(404).send({ error: "Not found" });
    }
    return reply.code(303).redirect(`/my-groups/${group.id}`);
  });

  app.post<{ Params: { groupId: string } }>(
    "/my-groups/:groupId/delete",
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
      if (!groupId) {
        return reply.code(404).send({ error: "Not found" });
      }
      const deleted = await options.database.query<{ id: string }>(
        `DELETE FROM groups
         WHERE id = $1 AND owner_id = $2
         RETURNING id`,
        [groupId, reader.id],
      );
      if (deleted.rowCount !== 1) {
        const group = await findGroup(options, groupId);
        return group
          ? deny(reply, { status: 403, error: "Forbidden" })
          : reply.code(404).send({ error: "Not found" });
      }
      return reply.code(303).redirect("/my-groups");
    },
  );
}
