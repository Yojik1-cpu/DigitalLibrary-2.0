import type { ContentPosition } from "./book.js";

export type Passage = { position: ContentPosition; endOffset: number; version: string };

export type PassageHit = Passage & {
  bookId: string;
  chapter?: string;
  snippet: string;
  match: "lexical" | "semantic";
};

export type SearchStatus = "found" | "not_found" | "indexing" | "unavailable";
export type Availability = "ready" | "pending" | "unavailable" | "no_text";
export type ResultMeta = {
  status: SearchStatus;
  revision: string;
  resultId?: string;
  partial: boolean;
  reason?: "timeout" | "overloaded" | "offline" | "failed";
};

export type PassagePage = {
  hits: PassageHit[];
  total: number;
  available?: number;
  expanded?: boolean;
  status: SearchStatus;
  resultId?: string;
  revision?: string;
};
