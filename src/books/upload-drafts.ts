import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { BookDraft, BookStoreDatabase, StoredBook } from "./store.js";
import { insertBookOnClient } from "./store.js";

const DRAFT_TTL_MS = 60 * 60 * 1000;

export type BookUploadDraftDatabase = BookStoreDatabase;

export type BookUploadDraftMetadata = Pick<
  BookDraft,
  "title" | "author" | "year" | "description" | "tags"
>;

export type BookUploadDraftPreview = BookUploadDraftMetadata & {
  id: string;
  sectionCount: number;
  imageCount: number;
  toc: { title: string; depth: number }[];
};

type DraftMetadataRow = BookUploadDraftMetadata & {
  id: string;
  section_count: number;
  image_count: number;
};

export function uploadSessionHash(sessionToken: string): Buffer {
  return createHash("sha256")
    .update(`book-upload-draft.${sessionToken}`)
    .digest();
}

export async function removeExpiredBookUploadDrafts(
  database: BookUploadDraftDatabase,
): Promise<void> {
  const client = await database.connect();
  try {
    await client.query(
      "DELETE FROM book_upload_drafts WHERE expires_at <= NOW()",
    );
  } finally {
    client.release();
  }
}

export async function createBookUploadDraft(
  database: BookUploadDraftDatabase,
  sessionHash: Buffer,
  draft: BookDraft,
): Promise<string> {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + DRAFT_TTL_MS);
  const client = await database.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM book_upload_drafts WHERE expires_at <= NOW()",
    );
    await client.query(
      `INSERT INTO book_upload_drafts
         (id, session_hash, title, author, year, description, tags, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        sessionHash,
        draft.title,
        draft.author,
        draft.year,
        draft.description,
        draft.tags,
        expiresAt,
      ],
    );

    for (const section of draft.sections) {
      await client.query(
        `INSERT INTO book_upload_draft_sections
           (draft_id, ordinal, title, plain_text, safe_html)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id,
          section.ordinal,
          section.title,
          section.plainText,
          section.safeHtml,
        ],
      );
    }

    for (const image of draft.images) {
      await client.query(
        `INSERT INTO book_upload_draft_images
           (draft_id, section_ordinal, source_path, media_type, content)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          id,
          image.sectionOrdinal,
          image.sourcePath,
          image.mediaType,
          image.content,
        ],
      );
    }

    for (const [index, entry] of draft.toc.entries()) {
      await client.query(
        `INSERT INTO book_upload_draft_toc
           (draft_id, section_ordinal, ordinal, title, anchor, text_offset, depth)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          id,
          entry.sectionOrdinal,
          index + 1,
          entry.title,
          entry.anchor,
          entry.offset ?? 0,
          entry.depth ?? 0,
        ],
      );
    }

    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findBookUploadDraft(
  database: BookUploadDraftDatabase,
  id: string,
  sessionHash: Buffer,
): Promise<BookUploadDraftPreview | null> {
  const client = await database.connect();
  try {
    await client.query(
      "DELETE FROM book_upload_drafts WHERE expires_at <= NOW()",
    );
    const result = await client.query<DraftMetadataRow>(
      `SELECT draft.id, draft.title, draft.author, draft.year,
              draft.description, draft.tags,
              (SELECT count(*)::integer FROM book_upload_draft_sections section
               WHERE section.draft_id = draft.id) AS section_count,
              (SELECT count(*)::integer FROM book_upload_draft_images image
               WHERE image.draft_id = draft.id) AS image_count
       FROM book_upload_drafts draft
       WHERE draft.id = $1 AND draft.session_hash = $2
         AND draft.expires_at > NOW()`,
      [id, sessionHash],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    const toc = await client.query<BookUploadDraftPreview["toc"][number]>(
      "SELECT title, depth FROM book_upload_draft_toc WHERE draft_id = $1 ORDER BY ordinal",
      [id],
    );
    return {
      id: row.id,
      toc: toc.rows,
      title: row.title,
      author: row.author,
      year: row.year,
      description: row.description,
      tags: row.tags,
      sectionCount: row.section_count,
      imageCount: row.image_count,
    };
  } finally {
    client.release();
  }
}

export async function cancelBookUploadDraft(
  database: BookUploadDraftDatabase,
  id: string,
  sessionHash: Buffer,
): Promise<boolean> {
  const client = await database.connect();
  try {
    const result = await client.query(
      `DELETE FROM book_upload_drafts
       WHERE id = $1 AND session_hash = $2 AND expires_at > NOW()
       RETURNING id`,
      [id, sessionHash],
    );
    return result.rowCount === 1;
  } finally {
    client.release();
  }
}

export async function saveBookUploadDraft(
  database: BookUploadDraftDatabase,
  id: string,
  sessionHash: Buffer,
  metadata: BookUploadDraftMetadata,
): Promise<StoredBook | null> {
  const client: PoolClient = await database.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM book_upload_drafts WHERE expires_at <= NOW()",
    );
    const draftResult = await client.query<BookUploadDraftMetadata>(
      `SELECT title, author, year, description, tags
       FROM book_upload_drafts
       WHERE id = $1 AND session_hash = $2 AND expires_at > NOW()
       FOR UPDATE`,
      [id, sessionHash],
    );
    if (!draftResult.rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }

    const sections = await client.query<BookDraft["sections"][number]>(
      `SELECT ordinal, title, plain_text AS "plainText", safe_html AS "safeHtml"
       FROM book_upload_draft_sections
       WHERE draft_id = $1
       ORDER BY ordinal`,
      [id],
    );
    const images = await client.query<BookDraft["images"][number]>(
      `SELECT section_ordinal AS "sectionOrdinal", source_path AS "sourcePath",
              media_type AS "mediaType", content
       FROM book_upload_draft_images
       WHERE draft_id = $1
       ORDER BY source_path`,
      [id],
    );
    const toc = await client.query<BookDraft["toc"][number]>(
      `SELECT section_ordinal AS "sectionOrdinal", title, anchor, text_offset AS "offset", depth
       FROM book_upload_draft_toc
       WHERE draft_id = $1
       ORDER BY ordinal`,
      [id],
    );

    const stored = await insertBookOnClient(client, {
      ...metadata,
      sections: sections.rows,
      images: images.rows,
      toc: toc.rows,
    });
    const removed = await client.query(
      `DELETE FROM book_upload_drafts
       WHERE id = $1 AND session_hash = $2
       RETURNING id`,
      [id, sessionHash],
    );
    if (removed.rowCount !== 1) {
      throw new Error("Book upload draft disappeared while saving");
    }
    await client.query("COMMIT");
    return stored;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
