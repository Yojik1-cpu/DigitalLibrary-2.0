import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Queryable, Role } from "../auth.js";
import { isHttpError, readerAccess, requireUser } from "../http/access.js";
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
  text_offset: number;
  depth: number;
};

const templatePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../views/card.html",
);

// Use the same illustration on the shelf and in the book dialog.
const landscapes = [
  ["M0 78Q45 57 90 74T200 66", "M0 89Q60 120 124 90T200 93", "M0 122Q48 92 116 122T200 119"],
  ["M0 64Q80 47 200 98", "M0 138Q60 68 200 63", "M0 97Q61 95 166 155H200"],
  ["M0 81H200", "M0 95Q37 89 98 99T200 85", "M0 110Q71 125 124 116T200 113"],
  ["M0 106Q40 115 83 63T200 55", "M0 102Q43 133 119 74T200 51", "M0 77Q35 75 78 120T200 110"],
  ["M0 91 45 63 84 78 151 52 200 76", "M0 70 53 89 97 82 174 111 200 98", "M0 125 50 108 72 112 139 85 200 76"],
  ["M0 61Q60 50 102 73T200 77", "M0 80 36 95 92 91 124 78 200 54", "M0 105 85 121 150 100 200 108"],
];

export function coverStyle(book: Pick<BookRow, "id" | "title">): number {
  return (Number(BigInt(book.id) % BigInt(landscapes.length)) + book.title.charCodeAt(0)) % landscapes.length;
}

export function coverContents(book: Pick<BookRow, "author" | "title">, variant: number): string {
  const author = book.author ? `<small>${escapeHtml(book.author)}</small>` : "";
  const [back, middle, front] = landscapes[variant];
  const titleClass = book.title.length > 20 ? ' class="long-title"' : "";
  return `${author}<span${titleClass}>${escapeHtml(book.title)}</span>
    <svg aria-hidden="true" viewBox="0 0 200 154" focusable="false">
      <circle cx="${variant % 2 ? 55 : 143}" cy="${48 + variant * 3}" r="${22 + variant}" fill="var(--sun)"/>
      <path d="${back}V155H0Z" fill="var(--far)"/>
      <path d="${middle}V155H0Z" fill="var(--mid)"/>
      <path d="${front}V155H0Z" fill="var(--near)"/>
      <path transform="translate(${variant % 2 ? 124 : 34} 37)" d="M0 1q5 -2 9 2q3 -5 9 -5M21 13q4 -2 7 1q3 -4 7 -4" fill="none" stroke="currentColor" stroke-width="1.25"/>
    </svg>`;
}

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

function readerUrl(bookId: string, groupId?: string, params: Record<string, string> = {}): string {
  const query = new URLSearchParams(params);
  if (groupId !== undefined) query.set("groupId", groupId);
  return `/reader/${encodeURIComponent(bookId)}${query.size ? "?" + query : ""}`;
}

function contentsMarkup(bookId: string, entries: readonly TocRow[], groupId?: string): string {
  if (entries.length === 0) {
    return "";
  }
  const items = entries.map((entry) => {
    const url = readerUrl(bookId, groupId, { sectionId: entry.section_id, offset: String(entry.text_offset) });
    return `<li data-section-id="${escapeHtml(entry.section_id)}" data-depth="${entry.depth}" style="margin-inline-start:${entry.depth}em"><a href="${escapeHtml(url)}">${escapeHtml(entry.title)}</a></li>`;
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
  dialog: boolean,
  groupId?: string,
): string {
  const coverVariant = coverStyle(book);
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
  const actions = `<div class="book-card-actions">
      ${dialog ? "" : groupId ? `<a class="text-button book-back" href="/my-groups/${escapeHtml(groupId)}">Вернуться в группу</a>` : '<a class="text-button book-back" href="/">Вернуться в каталог</a>'}
      <a class="text-button" href="${escapeHtml(readerUrl(book.id, groupId))}">Читать с начала</a>
      ${role === "reader" ? `<a class="text-button" href="${escapeHtml(readerUrl(book.id, groupId, { entry: "continue" }))}">Продолжить чтение</a>` : ""}
      ${groupButton}
      ${role === "reader" ? `<a class="text-button" href="/books/${escapeHtml(book.id)}/bookmarks">Закладки книги</a>` : ""}
    </div>`;
  return `<article class="book-detail"${dialog ? " data-book-detail" : ""}>
    ${dialog ? "" : actions}
    <div class="book-summary">
      <div class="book-detail-cover book-cover cover-${coverVariant}" aria-hidden="true">${dialog ? coverContents(book, coverVariant) : `<span>${escapeHtml(book.title)}</span>`}</div>
      <div class="book-detail-info">
        ${dialog ? `<h2 id="modal-title">${escapeHtml(book.title)}</h2>`
          : `<p class="eyebrow">Карточка книги</p><h1>${escapeHtml(book.title)}</h1>`}
        ${paragraph("author", book.author)}
        ${year}
        ${paragraph("description", book.description)}
        ${tagsMarkup(book.tags)}
        ${updatedNotice}
        ${editLink}
        ${groupFeedback}
        ${dialog ? actions : ""}
      </div>
    </div>
    ${contentsMarkup(book.id, contents, groupId)}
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
    Querystring: { view?: string; updated?: string; groupCreated?: string; groupUpdated?: string; groupId?: string };
  }>("/books/:bookId", async (request, reply) => {
    const { groupId } = request.query;
    const access = groupId === undefined ? await requireUser(request, options) : await readerAccess(request, options);
    if (isHttpError(access)) {
      return access.status === 401 ? reply.redirect("/login") : notFound(reply);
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
      `SELECT section_id, title, text_offset, depth
       FROM toc
       WHERE book_id = $1
       ORDER BY ordinal ASC`,
      [bookId],
    );
    const dialog = request.query.view === "dialog";
    const card = cardMarkup(
      book,
      contents.rows,
      access.user.role,
      request.query.updated === "1" && access.user.role === "librarian",
      request.query.groupCreated === "1" && access.user.role === "reader",
      request.query.groupUpdated === "1" && access.user.role === "reader",
      dialog,
      groupId,
    );
    reply.type("text/html; charset=utf-8").header("Cache-Control", "private, no-store");
    const detail = `${card}${access.user.role === "reader" ? '<dialog class="group-picker-dialog" id="group-picker-dialog" aria-label="Добавить книгу в группу"><div data-group-picker-content role="status">Загрузка списка групп…</div></dialog>' : ""}`;
    if (dialog) return detail;
    const template = await readFile(templatePath, "utf8");
    return renderApplicationPage(
      template.replace("{{card}}", () => detail),
      {},
      access.user.role,
      "catalog",
    );
  });
}
