import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { isHttpError, requireUser } from "../http/access.js";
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

function contentsMarkup(bookId: string, entries: readonly TocRow[]): string {
  if (entries.length === 0) {
    return "";
  }
  const items = entries.map((entry) => {
    const url = `/reader/${encodeURIComponent(bookId)}?sectionId=${encodeURIComponent(entry.section_id)}&offset=0`;
    return `<li data-section-id="${escapeHtml(entry.section_id)}"><a href="${escapeHtml(url)}">${escapeHtml(entry.title)}</a></li>`;
  });
  return `<section class="contents"><h2>Содержание</h2><ol>${items.join("")}</ol></section>`;
}

function cardMarkup(
  book: BookRow,
  contents: readonly TocRow[],
  role: Role,
  updated: boolean,
  groupCreated: boolean,
  groupUpdated: boolean,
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
  const groupButton =
    role === "reader"
      ? `<button class="group-picker-trigger" type="button" data-group-picker-book="${escapeHtml(book.id)}" aria-haspopup="dialog" aria-controls="group-picker-dialog" aria-label="В группы · ${escapeHtml(book.title)}">В группы</button>`
      : "";
  const groupFeedback = groupCreated
    ? `<p class="form-success" role="status">Книга добавлена в вашу первую группу.</p>`
    : groupUpdated
      ? `<p class="form-success" role="status">Список групп обновлён.</p>`
      : "";
  return `<article class="book-detail">
    <div class="book-card-actions">
      <a class="text-button book-back" href="/">Вернуться в каталог</a>
      <a class="text-button" href="/reader/${escapeHtml(book.id)}">Читать с начала</a>
      ${role === "reader" ? `<a class="text-button" href="/reader/${escapeHtml(book.id)}?entry=continue">Продолжить чтение</a>` : ""}
      ${groupButton}
      ${role === "reader" ? `<a class="text-button" href="/books/${escapeHtml(book.id)}/bookmarks">Закладки книги</a>` : ""}
    </div>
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
        ${groupFeedback}
      </div>
    </div>
    ${contentsMarkup(book.id, contents)}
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
    Querystring: { updated?: string; groupCreated?: string; groupUpdated?: string };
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
    const template = await readFile(templatePath, "utf8");
    const card = cardMarkup(
      book,
      contents.rows,
      access.user.role,
      request.query.updated === "1" && access.user.role === "librarian",
      request.query.groupCreated === "1" && access.user.role === "reader",
      request.query.groupUpdated === "1" && access.user.role === "reader",
    );
    reply.type("text/html; charset=utf-8");
    return renderApplicationPage(
      template.replace(
        "{{card}}",
        `${card}${access.user.role === "reader" ? '<dialog class="group-picker-dialog" id="group-picker-dialog" aria-label="Добавить книгу в группу"><div data-group-picker-content role="status">Загрузка списка групп…</div></dialog>' : ""}`,
      ),
      {},
      access.user.role,
      "catalog",
    );
  });
}
