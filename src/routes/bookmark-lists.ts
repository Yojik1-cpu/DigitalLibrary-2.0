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
type PageParams = { bookId?: string; folder?: string };
const template = new URL("../../views/bookmarks.html", import.meta.url);
const notFound = { status: 404, error: "Not found" } as const;
const myBookmarksPath = "/my-bookmarks";
const localFolderTitle = "Общие закладки";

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

function listPath({ bookId, folder }: PageParams) {
  if (bookId) return `/books/${bookId}/bookmarks`;
  return folder ? `${myBookmarksPath}/${folder}` : myBookmarksPath;
}

function bookmarkFoldersMarkup(bookmarks: readonly BookmarkRow[], groups: { id: string; name: string }[]) {
  const counts = new Map<string, number>();
  for (const bookmark of bookmarks) {
    for (const placement of bookmark.placements) {
      const folder = placement.groupId ?? "local";
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }

  return `<ul class="group-grid bookmark-folders">${[{ id: "local", name: localFolderTitle }, ...groups].map(group => `
    <li><a class="group-card bookmark-folder" href="${escapeHtml(listPath({ folder: group.id }))}">
      <strong class="group-card-link">${escapeHtml(group.name)}</strong>
      <span>Закладок: ${counts.get(group.id) ?? 0}</span>
      <span class="bookmark-folder-arrow" aria-hidden="true">›</span>
    </a></li>`).join("")}</ul>`;
}

export function registerBookmarkListRoutes(app: FastifyInstance, options: Options): void {
  for (const url of [myBookmarksPath, `${myBookmarksPath}/:folder`, "/books/:bookId/bookmarks"]) {
    app.get<{ Params: PageParams }>(url, async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return access.status === 401 ? reply.redirect("/login") : deny(reply, access);
      const { bookId, folder } = request.params;
      const readerId = access.user.id;
      let heading = "Мои закладки";
      let back = "";
      if (bookId !== undefined) {
        if (!validBookmarkId(bookId)) return deny(reply, notFound);
        const { rows } = await options.database.query<{ title: string }>("SELECT title FROM books WHERE id = $1", [bookId]);
        if (!rows[0]) return deny(reply, notFound);
        heading = `Закладки · ${rows[0].title}`;
        back = `<a class="text-button group-back" href="/books/${bookId}">К карточке книги</a>`;
      } else if (folder !== undefined) {
        heading = localFolderTitle;
        if (folder !== "local") {
          if (!validBookmarkId(folder)) return deny(reply, notFound);
          const { rows } = await options.database.query<{ name: string }>(
            "SELECT name FROM groups WHERE id = $1 AND owner_id = $2", [folder, readerId],
          );
          if (!rows[0]) return deny(reply, notFound);
          heading = rows[0].name;
        }
        back = `<a class="text-button group-back" href="${myBookmarksPath}">Все разделы закладок</a>`;
      }

      const groupId = folder === "local" ? undefined : folder;
      const bookmarks = await listBookmarks(options.database, readerId, { bookId, groupId });
      let list: string;
      if (bookId === undefined && folder === undefined) {
        const { rows } = await options.database.query<{ id: string; name: string }>(
          "SELECT id, name FROM groups WHERE owner_id = $1 ORDER BY name, id", [readerId],
        );
        list = bookmarkFoldersMarkup(bookmarks, rows);
      } else {
        const inFolder = folder === undefined ? bookmarks : bookmarks.flatMap(bookmark => {
          const placements = bookmark.placements.filter(placement => placement.groupId === (groupId ?? null));
          return placements.length ? [{ ...bookmark, placements }] : [];
        });
        const csrf = csrfTokenForSession(access.sessionToken, options.sessionSecret);
        list = bookmarkListMarkup(inFolder, listPath(request.params), csrf);
      }

      const page = renderApplicationPage(await readFile(template, "utf8"), { heading }, access.user.role,
        bookId ? "catalog" : "my-bookmarks");
      return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store")
        .send(page.replace("<!--BOOKMARKS-->", () => back + list));
    });

    app.post<{ Params: PageParams & { bookmarkId: string } }>(`${url}/:bookmarkId/delete`, async (request, reply) => {
      const access = await requireBookmarkReader(request, options);
      if (isHttpError(access)) return deny(reply, access);
      const { bookId, bookmarkId, folder } = request.params;
      if (!validBookmarkId(bookmarkId) || (bookId !== undefined && !validBookmarkId(bookId))
        || (folder !== undefined && folder !== "local" && !validBookmarkId(folder))) {
        return deny(reply, notFound);
      }
      const error = await deleteBookmark(options.database, bookmarkId, access.user.id, bookId);
      return error ? deny(reply, error) : reply.redirect(listPath(request.params), 303);
    });
  }
}
