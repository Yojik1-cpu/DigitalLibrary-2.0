import type { Pool, PoolClient } from "pg";
import { schedule } from "../search/search-index.js";

export class BookStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookStoreError";
  }
}

export type BookSectionDraft = {
  ordinal: number;
  title: string | null;
  plainText: string;
  safeHtml: string;
};

export type BookImageDraft = {
  sectionOrdinal: number | null;
  sourcePath: string;
  mediaType: string;
  content: Buffer;
};

export type BookTocDraft = {
  sectionOrdinal: number;
  title: string;
  anchor: string | null;
  offset?: number;
  depth?: number;
};

export type BookDraft = {
  title: string;
  author: string | null;
  year: number | null;
  description: string | null;
  tags: readonly string[];
  sections: readonly BookSectionDraft[];
  images: readonly BookImageDraft[];
  toc: readonly BookTocDraft[];
};

export type BookStoreDatabase = Pick<Pool, "connect">;

export type StoredBook = {
  id: string;
  sections: { id: string; ordinal: number }[];
  images: { id: string; sourcePath: string; sectionId: string | null }[];
  toc: { id: string; sectionId: string; anchor: string | null }[];
};

function hasReadableText(value: string): boolean {
  return /\S/.test(value);
}

export async function insertBook(
  database: BookStoreDatabase,
  draft: BookDraft,
): Promise<StoredBook> {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const stored = await insertBookOnClient(client, draft);
    await client.query("COMMIT");
    return stored;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function insertBookOnClient(
  client: PoolClient,
  draft: BookDraft,
): Promise<StoredBook> {
  if (!hasReadableText(draft.title)) {
    throw new BookStoreError("Title must contain a non-whitespace character");
  }
  if (
    draft.sections.length === 0 ||
    draft.sections.some((section) => !hasReadableText(section.plainText))
  ) {
    throw new BookStoreError("Section text must be readable");
  }

  const book = await client.query<{ id: string }>(
    `INSERT INTO books (title, author, year, description, tags)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [draft.title, draft.author, draft.year, draft.description, draft.tags],
  );
  const bookId = book.rows[0].id;
  const sectionIds = new Map<number, string>();
  const sections: StoredBook["sections"] = [];

  for (const section of draft.sections) {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO sections (book_id, ordinal, title, plain_text, safe_html)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [bookId, section.ordinal, section.title, section.plainText, section.safeHtml],
    );
    const sectionId = inserted.rows[0].id;
    sectionIds.set(section.ordinal, sectionId);
    sections.push({ id: sectionId, ordinal: section.ordinal });
  }

  const images: StoredBook["images"] = [];
  for (const image of draft.images) {
    const sectionId =
      image.sectionOrdinal === null
        ? null
        : sectionIds.get(image.sectionOrdinal);
    if (image.sectionOrdinal !== null && !sectionId) {
      throw new BookStoreError("Image section does not belong to this book");
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO images (book_id, section_id, source_path, media_type, content)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [bookId, sectionId, image.sourcePath, image.mediaType, image.content],
    );
    images.push({
      id: inserted.rows[0].id,
      sourcePath: image.sourcePath,
      sectionId: sectionId ?? null,
    });
  }

  const toc: StoredBook["toc"] = [];
  for (const [index, entry] of draft.toc.entries()) {
    const sectionId = sectionIds.get(entry.sectionOrdinal);
    if (!sectionId) {
      throw new BookStoreError("Contents entry does not belong to this book");
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO toc (book_id, section_id, ordinal, title, anchor, text_offset, depth)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [bookId, sectionId, index + 1, entry.title, entry.anchor, entry.offset ?? 0, entry.depth ?? 0],
    );
    toc.push({
      id: inserted.rows[0].id,
      sectionId,
      anchor: entry.anchor,
    });
  }

  await schedule(client, bookId);
  return { id: bookId, sections, images, toc };
}
