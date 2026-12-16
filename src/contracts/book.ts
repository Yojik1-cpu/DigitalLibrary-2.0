import type { Availability } from "./search.js";

export type BookId = string;
export type SectionId = string;

/**
 * Stable place in a book. Screen pages are derived and are not stored.
 * `offset` is a UTF-16 code unit index into the section's plain text.
 */
export type ContentPosition = {
  sectionId: SectionId;
  offset: number;
};

export type BookRecord = {
  id: BookId;
  title: string;
  author: string | null;
  year: number | null;
  description: string | null;
  tags: readonly string[];
  openCount: number;
};

export type BookSection = {
  id: SectionId;
  bookId: BookId;
  ordinal: number;
  title: string | null;
  plainText: string;
  safeHtml: string;
};

export type BookImage = {
  id: string;
  bookId: BookId;
  sectionId: SectionId | null;
  sourcePath: string;
  mediaType: string;
};

export type TocEntry = {
  id: string;
  bookId: BookId;
  sectionId: SectionId;
  ordinal: number;
  title: string;
  anchor: string | null;
};

export type ReaderBook = {
  readerId: string;
  searchAvailability: Availability;
  firstSectionId: SectionId | null;
  role: "reader" | "librarian";
};

export type ReaderSection = {
  id: SectionId;
  title: string | null;
  plainText: string;
  safeHtml: string;
  previousSectionId: SectionId | null;
  nextSectionId: SectionId | null;
};
