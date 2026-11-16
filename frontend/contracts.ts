/**
 * Stable frontend boundary for the first backend integration.
 *
 * These types intentionally describe capabilities, not URLs or payloads. The
 * backend can choose its transport while the UI keeps a small, testable seam.
 */
export interface BookSummary {
  id: string;
  title: string;
  author: string;
  year?: number;
  description?: string;
  coverUrl?: string;
}

export interface ReaderDocument {
  bookId: string;
  sectionId: string;
  title: string;
  content: string;
}

export interface LibraryApi {
  signIn(credentials: {
    login: string;
    password: string;
  }): Promise<{
    userId: string;
    role: "reader" | "librarian";
    displayName?: string;
  }>;
  listBooks(query?: { search?: string }): Promise<ReadonlyArray<BookSummary>>;
  getReaderSection(bookId: string, sectionId: string): Promise<ReaderDocument>;
}
