export type ReaderBookmark = { id: string; title: string | null; offset: number };

export type ReaderBookmarks = {
  csrfToken: string;
  bookmarks: ReaderBookmark[];
  groups: { id: string; name: string }[];
};
