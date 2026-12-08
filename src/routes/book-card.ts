import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { isHttpError, requireUser } from "../http/access.js";
import { csrfTokenForSession } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";
import { escapeHtml } from "../views.js";

export type BookCardRouteOptions = {
  database: Queryable;
  sessionSecret: string;
};

type BookRow = {
  id: string;
  title: string;
  author: string | null;
  year: number | null;
  description: string | null;
  tags: string[] | null;
};

type TocRow = {
  section_id: string;
  title: string;
  anchor: string | null;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/card.html",
);

function filled(value: string | null): string | null {
  return value && /\S/.test(value) ? value : null;
}

function paragraph(className: string, value: string | null): string {
  const text = filled(value);
  return text ? `<p class="${className}">${escapeHtml(text)}</p>` : "";
}

function tagsMarkup(tags: readonly string[] | null): string {
  const visible = (tags ?? []).filter((tag) => /\S/.test(tag));
  if (visible.length === 0) {
    return "";
  }
  return `<ul class="tags">${visible.map((tag) => `<li>${escapeHtml(tag)}</li>`).join("")}</ul>`;
}

function contentsMarkup(entries: readonly TocRow[]): string {
  if (entries.length === 0) {
    return "";
  }
  const items = entries.map((entry) => {
    const anchor = filled(entry.anchor);
    const position = anchor
      ? ` <span class="anchor">${escapeHtml(anchor)}</span>`
      : "";
    return `<li data-section-id="${escapeHtml(entry.section_id)}">${escapeHtml(entry.title)}${position}</li>`;
  });
  return `<section class="contents"><h2>Содержание</h2><ol>${items.join("")}</ol></section>`;
}

function cardMarkup(
  book: BookRow,
  contents: readonly TocRow[],
  role: Role,
  updated: boolean,
  csrfToken: string,
  showFirstGroupForm: boolean,
): string {
  const numericId = Number.parseInt(book.id, 10);
  const coverVariant = Number.isSafeInteger(numericId)
    ? Math.abs(numericId) % 6
    : 0;
  const year = book.year === null ? "" : `<p class="year">${escapeHtml(String(book.year))}</p>`;
  const editLink =
    role === "librarian"
      ? `<a class="text-button edit-book-link" href="/books/${escapeHtml(book.id)}/edit">Редактировать</a>`
      : "";
  const updatedNotice = updated
    ? `<p class="form-success" role="status">Изменения сохранены.</p>`
    : "";
  const firstGroupForm =
    role === "reader" && showFirstGroupForm
      ? `<section class="first-group-panel">
          <h2>Создать первую группу</h2>
          <p>Эта книга сразу появится в новой группе.</p>
          <form class="group-form" method="post" action="/my-groups/from-book">
            <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="book_id" value="${escapeHtml(book.id)}">
            <label for="first-group-name">Название группы</label>
            <input id="first-group-name" name="name" type="text" maxlength="100" required>
            <label for="first-group-description">Описание <span class="form-help">(необязательно)</span></label>
            <textarea id="first-group-description" name="description" rows="3" maxlength="1000"></textarea>
            <button class="primary-button" type="submit">Создать группу с этой книгой</button>
          </form>
        </section>`
      : "";
  return `<article class="book-detail">
    <a class="text-button book-back" href="/">Вернуться в каталог</a>
    <div class="book-summary">
      <div class="book-detail-cover book-cover cover-${coverVariant}" aria-hidden="true"><span>${escapeHtml(book.title)}</span></div>
      <div class="book-detail-info">
        <p class="eyebrow">Карточка книги</p>
        <h1>${escapeHtml(book.title)}</h1>
        ${paragraph("author", book.author)}
        ${year}
        ${paragraph("description", book.description)}
        ${tagsMarkup(book.tags)}
        ${updatedNotice}
        ${editLink}
        ${firstGroupForm}
      </div>
    </div>
    ${contentsMarkup(contents)}
  </article>`;
}

function notFound(reply: FastifyReply) {
  return reply.code(404).type("text/html; charset=utf-8").send("<p>Book not found.</p>");
}

export function registerBookCardRoutes(
  app: FastifyInstance,
  options: BookCardRouteOptions,
): void {
  app.get<{
    Params: { bookId: string };
    Querystring: { updated?: string };
  }>("/books/:bookId", async (request, reply) => {
    const access = await requireUser(request, options);
    if (isHttpError(access)) {
      return reply.redirect("/login");
    }

    const { bookId } = request.params;
    if (!/^\d+$/.test(bookId)) {
      return notFound(reply);
    }

    const books = await options.database.query<BookRow>(
      `SELECT id, title, author, year, description, tags
       FROM books
       WHERE id = $1`,
      [bookId],
    );
    const book = books.rows[0];
    if (!book) {
      return notFound(reply);
    }

    const contents = await options.database.query<TocRow>(
      `SELECT section_id, title, anchor
       FROM toc
       WHERE book_id = $1
       ORDER BY ordinal ASC`,
      [bookId],
    );
    const showFirstGroupForm =
      access.user.role === "reader" &&
      (
        await options.database.query<{ id: string }>(
          "SELECT id FROM groups WHERE owner_id = $1 ORDER BY id LIMIT 1",
          [access.user.id],
        )
      ).rowCount === 0;
    const template = await readFile(templatePath, "utf8");
    reply.type("text/html; charset=utf-8");
    return renderApplicationPage(
      template.replace(
        "{{card}}",
        cardMarkup(
          book,
          contents.rows,
          access.user.role,
          request.query.updated === "1" && access.user.role === "librarian",
          csrfTokenForSession(access.sessionToken, options.sessionSecret),
          showFirstGroupForm,
        ),
      ),
      {},
      access.user.role,
      "catalog",
    );
  });
}
