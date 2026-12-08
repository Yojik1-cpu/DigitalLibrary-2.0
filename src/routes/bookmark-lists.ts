import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { Queryable } from "../auth.js";
import { deny, isHttpError } from "../http/access.js";
import { csrfTokenForSession } from "../http/forms.js";
import { renderApplicationPage } from "../page.js";
import { escapeHtml } from "../views.js";
import { deleteBookmark, requireBookmarkReader, validBookmarkId } from "./bookmarks.js";

type Options = { database: Queryable; sessionSecret: string };
type Placement = { groupId: string | null; label: string };
type BookmarkRow = {
  id: string;
  book_id: string;
  book_title: string;
  section_id: string;
  section_title: string | null;
  start_offset: number;
  title: string | null;
  description: string | null;
  placements: Placement[];
};
type PageParams = { bookId?: string };
const template = new URL("../../views/bookmarks.html", import.meta.url);
const notFound = { status: 404, error: "Not found" } as const;

export async function listBookmarks(
  database: Queryable,
  readerId: string,
  scope: { bookId?: string; groupId?: string } = {},
) {
  const { rows } = await database.query<BookmarkRow>(
    `SELECT bm.id, bm.book_id, b.title AS book_title, bm.section_id,
            s.title AS section_title, bm.start_offset, bm.title, bm.description,
            jsonb_agg(jsonb_build_object(
              'groupId', placement.group_id::text, 'label', COALESCE(g.name, 'Личная библиотека')
            ) ORDER BY placement.group_id NULLS FIRST) AS placements
     FROM bookmarks AS bm
     JOIN books AS b ON b.id = bm.book_id
     JOIN sections AS s ON s.id = bm.section_id AND s.book_id = bm.book_id
     JOIN bookmark_placements AS placement ON placement.bookmark_id = bm.id
     LEFT JOIN groups AS g ON g.id = placement.group_id
     WHERE bm.reader_id = $1 AND ($2::bigint IS NULL OR bm.book_id = $2)
       AND ($3::bigint IS NULL OR (
         EXISTS (SELECT 1 FROM group_books WHERE group_id = $3 AND book_id = bm.book_id)
         AND (placement.group_id IS NULL OR placement.group_id = $3)
       ))
     GROUP BY bm.id, b.title, s.title
     ORDER BY bm.created_at DESC, bm.id DESC`,
    [readerId, scope.bookId ?? null, scope.groupId ?? null],
  );
  return rows;
}

function readerUrl(bookmark: BookmarkRow, groupId: string | null) {
  const query = new URLSearchParams({
    sectionId: bookmark.section_id,
    offset: String(bookmark.start_offset),
  });
  if (groupId !== null) query.set("groupId", groupId);
  return `/reader/${bookmark.book_id}?${query}`;
}

export function bookmarkListMarkup(
  bookmarks: readonly BookmarkRow[],
  base: string,
  csrfToken: string,
  groupId?: string,
) {
  if (bookmarks.length === 0) {
    return '<div class="empty-state"><strong>Закладок пока нет</strong></div>';
  }
  return `<ul class="group-grid">${bookmarks.map(bookmark => {
    const position = bookmark.section_title || "Сохранённое место";
    const description = bookmark.description ? `<p>${escapeHtml(bookmark.description)}</p>` : "";
    const links = bookmark.placements.map(placement => {
      const label = placement.groupId === null ? "Открыть в читалке" : `Открыть в группе «${placement.label}»`;
      return `<a class="text-button" href="${escapeHtml(readerUrl(bookmark, placement.groupId))}">${escapeHtml(label)}</a>`;
    }).join("");
    const action = groupId === undefined
      ? { path: "delete", label: "Удалить закладку" }
      : bookmark.placements.some(placement => placement.groupId === groupId)
        ? { path: "remove-placement", label: "Убрать закладку из группы" }
        : null;
    const form = action ? `<form method="post" action="${escapeHtml(base)}/${bookmark.id}/${action.path}">
      <input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">
      <button class="delete-book" type="submit">${action.label}</button>
    </form>` : "";
    return `<li class="group-card">
      <strong class="group-card-link">${escapeHtml(bookmark.title ?? position)}</strong>
      <p>${escapeHtml(bookmark.book_title)}${bookmark.title ? ` · ${escapeHtml(position)}` : ""}</p>
      ${description}
      <div class="group-actions">${links}</div>
      ${form}
    </li>`;
  }).join("")}</ul>`;
}

function listPath(bookId?: string) {
  return bookId ? `/books/${bookId}/bookmarks` : "/my-bookmarks";
}

function groupedBookmarkListMarkup(bookmarks: readonly BookmarkRow[], csrfToken: string) {
  const base = listPath();
  if (!bookmarks.length) return bookmarkListMarkup(bookmarks, base, csrfToken);

  const local: BookmarkRow[] = [];
  const shared: BookmarkRow[] = [];
  const groups = new Map<string, { heading: string; bookmarks: BookmarkRow[] }>();
  for (const bookmark of bookmarks) {
    const [placement] = bookmark.placements;
    if (bookmark.placements.length > 1) {
      shared.push(bookmark);
    } else if (placement.groupId === null) {
      local.push(bookmark);
    } else {
      const group = groups.get(placement.groupId) ?? { heading: `Группа «${placement.label}»`, bookmarks: [] };
      group.bookmarks.push(bookmark);
      groups.set(placement.groupId, group);
    }
  }

  const sections = [
    { heading: "В книге", bookmarks: local },
    ...[...groups.values()].sort((a, b) => a.heading.localeCompare(b.heading, "ru")),
    { heading: "В нескольких местах", bookmarks: shared },
  ];
  return sections.filter(section => section.bookmarks.length).map((section, index) => `
    <section class="bookmark-list-section" aria-labelledby="bookmark-section-${index}">
      <h2 id="bookmark-section-${index}">${escapeHtml(section.heading)}</h2>
      ${bookmarkListMarkup(section.bookmarks, base, csrfToken)}
    </section>`).join("");
}

export function registerBookmarkListRoutes(app: FastifyInstance, options: Options): void {
  for (const url of ["/my-bookmarks", "/books/:bookId/bookmarks"]) {
    app.get<{ Params: PageParams }>(url, async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return access.status === 401 ? reply.redirect("/login") : deny(reply, access);
      const { bookId } = request.params;
      let bookTitle: string | undefined;
      if (bookId !== undefined) {
        if (!validBookmarkId(bookId)) return deny(reply, notFound);
        const { rows } = await options.database.query<{ title: string }>("SELECT title FROM books WHERE id = $1", [bookId]);
        if (!rows[0]) return deny(reply, notFound);
        bookTitle = rows[0].title;
      }

      const bookmarks = await listBookmarks(options.database, access.user.id, { bookId });
      const csrf = csrfTokenForSession(access.sessionToken, options.sessionSecret);
      const heading = bookTitle ? `Закладки · ${bookTitle}` : "Мои закладки";
      const back = bookId ? `<a class="text-button group-back" href="/books/${bookId}">К карточке книги</a>` : "";
      const page = renderApplicationPage(await readFile(template, "utf8"), { heading }, access.user.role,
        bookId ? "catalog" : "my-bookmarks");
      const list = bookId ? bookmarkListMarkup(bookmarks, listPath(bookId), csrf)
        : groupedBookmarkListMarkup(bookmarks, csrf);
      return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store")
        .send(page.replace("<!--BOOKMARKS-->", () => back + list));
    });

    app.post<{ Params: PageParams & { bookmarkId: string } }>(`${url}/:bookmarkId/delete`, async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId, bookmarkId } = request.params;
      if (!validBookmarkId(bookmarkId) || (bookId !== undefined && !validBookmarkId(bookId))) {
        return deny(reply, notFound);
      }
      const error = await deleteBookmark(options.database, bookmarkId, access.user.id, bookId);
      return error ? deny(reply, error) : reply.redirect(listPath(bookId), 303);
    });
  }
}
