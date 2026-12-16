import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { parseBook } from "../src/import/book-parser.js";
import { uploadLimits } from "../src/import/limits.js";
import { createTestDatabase } from "./database.js";
import { buildZip, epubWithToc, sampleEpub } from "./fixtures/epub-builder.js";
import { sampleFb2 } from "./fixtures/fb2-builder.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-upload-test-secret";
const attachmentPath = process.env.TEST_EPUB_PATH;

type MultipartFile = {
  filename: string;
  bytes: Uint8Array;
};

type MetadataFields = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string;
};

function multipartPayload(
  csrfToken: string | null,
  file: MultipartFile,
  fileFirst = false,
) {
  const boundary = "digital-library-test-boundary";
  const field = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrfToken ?? ""}\r\n`,
  );
  const upload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="epub"; filename="${file.filename}"\r\nContent-Type: application/epub+zip\r\n\r\n`,
    ),
    Buffer.from(file.bytes),
    Buffer.from("\r\n"),
  ]);
  const body = Buffer.concat([
    ...(fileFirst ? [upload, field] : [field, upload]),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function reviewPayload(
  csrfToken: string,
  fields: MetadataFields,
  extra: Record<string, string> = {},
): string {
  return new URLSearchParams({ _csrf: csrfToken, ...fields, ...extra }).toString();
}

test(
  "EPUB and FB2 uploads preview server-side drafts and only explicit save creates a book",
  { skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });
    const limitedApp = buildApp({
      database: database.pool,
      sessionSecret,
      uploadLimits: { ...uploadLimits, maxCompressedBytes: 64 },
    });

    try {
      await migrate(database.pool);
      const users = await database.pool.query<{ id: string; role: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('upload-librarian', 'unused', 'librarian'),
                ('upload-other-librarian', 'unused', 'librarian'),
                ('upload-reader', 'unused', 'reader')
         RETURNING id, role`,
      );
      const librarianId = users.rows.find((user) => user.role === "librarian")?.id;
      const otherLibrarianId = users.rows
        .filter((user) => user.role === "librarian")
        .map((user) => user.id)
        .find((id) => id !== librarianId);
      const readerId = users.rows.find((user) => user.role === "reader")?.id;
      assert.ok(librarianId);
      assert.ok(otherLibrarianId);
      assert.ok(readerId);
      const librarianToken = createSessionToken(librarianId, sessionSecret);
      const otherLibrarianToken = createSessionToken(
        otherLibrarianId,
        sessionSecret,
      );
      const readerToken = createSessionToken(readerId, sessionSecret);
      const librarianCookie = `dl_session=${librarianToken}`;
      const otherLibrarianCookie = `dl_session=${otherLibrarianToken}`;
      const readerCookie = `dl_session=${readerToken}`;
      const csrfToken = csrfTokenForSession(librarianToken, sessionSecret);
      const otherLibrarianCsrf = csrfTokenForSession(
        otherLibrarianToken,
        sessionSecret,
      );

      const loginRedirect = await app.inject({
        method: "GET",
        url: "/manage-books/upload",
      });
      assert.equal(loginRedirect.statusCode, 302);
      assert.equal(loginRedirect.headers.location, "/login");
      const readerPage = await app.inject({
        method: "GET",
        url: "/manage-books/upload",
        headers: { cookie: readerCookie },
      });
      assert.equal(readerPage.statusCode, 403);
      const librarianPage = await app.inject({
        method: "GET",
        url: "/manage-books/upload",
        headers: { cookie: librarianCookie },
      });
      assert.equal(librarianPage.statusCode, 200);
      assert.match(librarianPage.body, /enctype="multipart\/form-data"/);
      assert.match(librarianPage.body, /name="_csrf"/);
      assert.match(librarianPage.body, /32 МБ/);
      assert.doesNotMatch(librarianPage.body, /оригинальный архив не хранится/);
      assert.match(librarianPage.body, /accept="[^"]*\.fb2/);
      assert.match(librarianPage.body, /Проверить книгу/);

      const files: MultipartFile[] = [
        { filename: "sample.epub", bytes: sampleEpub() },
        { filename: "chapters.epub", bytes: epubWithToc("nav") },
        { filename: "letter.fb2", bytes: sampleFb2() },
      ];
      if (attachmentPath) {
        files.push({
          filename: path.basename(attachmentPath),
          bytes: await readFile(attachmentPath),
        });
      }

      for (const [index, file] of files.entries()) {
        const parsedFile = await parseBook(
          file.filename,
          Buffer.from(file.bytes),
          uploadLimits,
        );
        assert.ok(parsedFile.ok);
        if (!parsedFile.ok) {
          throw new Error("Expected book fixture to parse");
        }
        const expectedImages = new Map<
          string,
          { mediaType: string; content: Buffer }
        >();
        for (const section of parsedFile.book.sections) {
          for (const image of section.images) {
            expectedImages.set(image.sourcePath, image);
          }
        }

        const jobsBefore = (await database.pool.query("SELECT 1 FROM book_search_index")).rowCount!;
        const booksBeforeParse = await database.pool.query<{ count: string }>(
          "SELECT count(*) AS count FROM books",
        );
        const multipart = multipartPayload(csrfToken, file);
        const uploaded = await app.inject({
          method: "POST",
          url: "/manage-books/upload",
          headers: {
            cookie: librarianCookie,
            "content-type": multipart.contentType,
          },
          payload: multipart.body,
        });
        assert.equal(uploaded.statusCode, 303, uploaded.body);
        const reviewUrl = uploaded.headers.location ?? "";
        assert.match(
          reviewUrl,
          /^\/manage-books\/review\/[0-9a-f-]{36}$/i,
        );
        const draftId = reviewUrl.split("/").pop();
        assert.ok(draftId);
        assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, jobsBefore);

        const booksAfterParse = await database.pool.query<{ count: string }>(
          "SELECT count(*) AS count FROM books",
        );
        assert.equal(
          booksAfterParse.rows[0].count,
          booksBeforeParse.rows[0].count,
        );

        const preview = await app.inject({
          method: "GET",
          url: reviewUrl,
          headers: { cookie: librarianCookie },
        });
        assert.equal(preview.statusCode, 200);
        assert.match(preview.body, /Проверьте метаданные книги/);
        assert.match(preview.body, /Сохранить книгу/);
        assert.match(preview.body, /Разделов: <strong>\d+<\/strong>/);
        if (file.filename === "letter.fb2") {
          assert.match(preview.body, /name="title" value="Letter"/);
          assert.match(preview.body, /Содержание[\s\S]*One[\s\S]*Two/);
        }
        if (index === 0) {
          assert.match(preview.body, /name="title" value="Sample"/);
        }

        if (index === 1) {
          assert.match(preview.body, /Разделов: <strong>1<\/strong>/);
          assert.match(preview.body, /Содержание[\s\S]*Глава[\s\S]*Подраздел/);
        }

        const foreignPreview = await app.inject({
          method: "GET",
          url: reviewUrl,
          headers: { cookie: otherLibrarianCookie },
        });
        assert.equal(foreignPreview.statusCode, 404);
        const foreignSave = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: otherLibrarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(otherLibrarianCsrf, {
            title: "Not the draft owner",
            author: "",
            year: "",
            description: "",
            tags: "",
          }),
        });
        assert.equal(foreignSave.statusCode, 404);
        const readerPreview = await app.inject({
          method: "GET",
          url: reviewUrl,
          headers: { cookie: readerCookie },
        });
        assert.equal(readerPreview.statusCode, 403);

        const sections = await database.pool.query<{
          ordinal: number;
          plain_text: string;
          safe_html: string;
        }>(
          `SELECT ordinal, plain_text, safe_html
           FROM book_upload_draft_sections
           WHERE draft_id = $1
           ORDER BY ordinal`,
          [draftId],
        );
        assert.ok(sections.rows.length > 0);
        assert.ok(sections.rows.every((section) => section.plain_text.trim()));
        assert.doesNotMatch(
          sections.rows.map((section) => section.safe_html).join(" "),
          /<script|onerror=|javascript:/i,
        );

        const changedMetadata: MetadataFields = {
          title: `Reviewed sample ${index + 1}`,
          author: "Library editor",
          year: "2024",
          description: "Updated from the metadata preview.",
          tags: "fiction\n checked ",
        };
        const invalidCsrf = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload("invalid-token", changedMetadata),
        });
        assert.equal(invalidCsrf.statusCode, 400);
        const afterBadCsrf = await database.pool.query<{ count: string }>(
          "SELECT count(*) AS count FROM books",
        );
        assert.equal(
          afterBadCsrf.rows[0].count,
          booksBeforeParse.rows[0].count,
        );

        const invalidMetadata = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(csrfToken, {
            ...changedMetadata,
            title: "   ",
          }),
        });
        assert.equal(invalidMetadata.statusCode, 400);
        assert.match(invalidMetadata.body, /Укажите название книги/);
        const invalidYear = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(csrfToken, {
            ...changedMetadata,
            year: "10000",
          }),
        });
        assert.equal(invalidYear.statusCode, 400);
        assert.match(invalidYear.body, /от 1 до 9999/);
        const afterInvalidSave = await database.pool.query<{ count: string }>(
          "SELECT count(*) AS count FROM books",
        );
        assert.equal(
          afterInvalidSave.rows[0].count,
          booksBeforeParse.rows[0].count,
        );

        const forbiddenSave = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: readerCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(
            csrfTokenForSession(readerToken, sessionSecret),
            changedMetadata,
          ),
        });
        assert.equal(forbiddenSave.statusCode, 403);

        const saved = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(csrfToken, changedMetadata, {
            filename: "client-tampered.epub",
            sections: "[]",
            images: "[]",
            safeHtml: "<script>alert(1)</script>",
          }),
        });
        assert.equal(saved.statusCode, 303, saved.body);
        assert.match(saved.headers.location ?? "", /^\/books\/\d+$/);
        const bookUrl = saved.headers.location ?? "";
        const bookId = bookUrl.split("/").pop();
        assert.ok(bookId);
        assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, jobsBefore + 2);
        const jobs = await database.pool.query(
          "SELECT kind, status FROM book_search_index WHERE book_id = $1 ORDER BY kind",
          [bookId],
        );
        assert.deepEqual(jobs.rows, [
          { kind: "metadata", status: "pending" },
          { kind: "text", status: "pending" },
        ]);

        const books = await database.pool.query<{
          title: string;
          author: string | null;
          year: number | null;
          description: string | null;
          tags: string[];
        }>(
          "SELECT title, author, year, description, tags FROM books WHERE id = $1",
          [bookId],
        );
        assert.deepEqual(books.rows[0], {
          title: changedMetadata.title,
          author: changedMetadata.author,
          year: 2024,
          description: changedMetadata.description,
          tags: ["fiction", "checked"],
        });

        const card = await app.inject({
          method: "GET",
          url: bookUrl,
          headers: { cookie: librarianCookie },
        });
        assert.equal(card.statusCode, 200);
        assert.ok(card.body.includes(changedMetadata.title));
        assert.doesNotMatch(card.body, /<script>alert/);
        if (file.filename === "letter.fb2") {
          const toc = await database.pool.query(
            `SELECT t.title, t.depth, s.ordinal, t.text_offset FROM toc t
             JOIN sections s ON s.id = t.section_id WHERE t.book_id = $1 ORDER BY t.ordinal`,
            [bookId],
          );
          assert.deepEqual(toc.rows, [
            { title: "One", depth: 0, ordinal: 1, text_offset: 0 },
            { title: "Two", depth: 1, ordinal: 2, text_offset: 0 },
          ]);
        }

        if (index === 1) {
          const { rows } = await database.pool.query(
            "SELECT section_id, ordinal, text_offset, depth FROM toc WHERE book_id = $1 ORDER BY ordinal",
            [bookId],
          );
          const sectionId = rows[0].section_id;
          const secondOffset = "Пролог 📚 Глава ".length;
          assert.deepEqual(rows, [
            { section_id: sectionId, ordinal: 1, text_offset: "Пролог 📚 ".length, depth: 0 },
            { section_id: sectionId, ordinal: 2, text_offset: secondOffset, depth: 1 },
          ]);
          assert.ok(card.body.includes(`/reader/${bookId}?sectionId=${sectionId}&amp;offset=${secondOffset}`));
        }

        const storedSections = await database.pool.query<{
          ordinal: number;
          plain_text: string;
          safe_html: string;
        }>(
          `SELECT ordinal, plain_text, safe_html
           FROM sections WHERE book_id = $1 ORDER BY ordinal`,
          [bookId],
        );
        assert.deepEqual(
          storedSections.rows.map((section) => section.plain_text),
          sections.rows.map((section) => section.plain_text),
        );
        const storedImages = await database.pool.query<{
          source_path: string;
          media_type: string;
          content: Buffer;
        }>(
          `SELECT source_path, media_type, content
           FROM images WHERE book_id = $1 ORDER BY source_path`,
          [bookId],
        );
        assert.equal(storedImages.rows.length, expectedImages.size);
        for (const image of storedImages.rows) {
          const expected = expectedImages.get(image.source_path);
          assert.ok(expected);
          assert.equal(image.media_type, expected.mediaType);
          assert.ok(image.content.equals(expected.content));
        }
        assert.doesNotMatch(
          storedSections.rows.map((section) => section.safe_html).join(" "),
          /<script|onerror=|javascript:/i,
        );

        const replay = await app.inject({
          method: "POST",
          url: `${reviewUrl}/save`,
          headers: {
            cookie: librarianCookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: reviewPayload(csrfToken, changedMetadata),
        });
        assert.equal(replay.statusCode, 404);
        const afterReplay = await database.pool.query<{ count: string }>(
          "SELECT count(*) AS count FROM books",
        );
        assert.equal(
          afterReplay.rows[0].count,
          String(Number(booksBeforeParse.rows[0].count) + 1),
        );
      }

      const storedBeforeFailures = await database.pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM books",
      );
      const wrongCsrf = multipartPayload("invalid-token", {
        filename: "sample.epub",
        bytes: sampleEpub(),
      });
      const csrfFailure = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": wrongCsrf.contentType,
        },
        payload: wrongCsrf.body,
      });
      assert.equal(csrfFailure.statusCode, 400);
      assert.match(csrfFailure.body, /подтвердить отправку формы/);

      const noCsrf = multipartPayload(null, {
        filename: "sample.epub",
        bytes: sampleEpub(),
      }, true);
      const missingCsrf = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": noCsrf.contentType,
        },
        payload: noCsrf.body,
      });
      assert.equal(missingCsrf.statusCode, 400);

      const invalid = multipartPayload(csrfToken, {
        filename: "not-an-epub.epub",
        bytes: buildZip({ "hello.txt": "not an epub" }),
      });
      const invalidUpload = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": invalid.contentType,
        },
        payload: invalid.body,
      });
      assert.equal(invalidUpload.statusCode, 400);
      assert.match(invalidUpload.body, /Выберите книгу в формате EPUB или FB2/);

      const damaged = multipartPayload(csrfToken, {
        filename: "damaged.fb2",
        bytes: sampleFb2().subarray(0, -20),
      });
      const damagedUpload = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: { cookie: librarianCookie, "content-type": damaged.contentType },
        payload: damaged.body,
      });
      assert.equal(damagedUpload.statusCode, 400);
      assert.match(damagedUpload.body, /Не удалось прочитать книгу\. Проверьте файл и его размер/);
      assert.equal((await database.pool.query("SELECT 1 FROM book_upload_drafts")).rowCount, 0);

      const oversized = multipartPayload(csrfToken, {
        filename: "sample.epub",
        bytes: sampleEpub(),
      });
      const tooLarge = await limitedApp.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": oversized.contentType,
        },
        payload: oversized.body,
      });
      assert.equal(tooLarge.statusCode, 413);
      assert.match(tooLarge.body, /превышает допустимый размер/);

      const readerUpload = multipartPayload(
        csrfTokenForSession(readerToken, sessionSecret),
        { filename: "sample.epub", bytes: sampleEpub() },
      );
      const forbidden = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: readerCookie,
          "content-type": readerUpload.contentType,
        },
        payload: readerUpload.body,
      });
      assert.equal(forbidden.statusCode, 403);

      const brokenUpload = multipartPayload(csrfToken, {
        filename: "broken-draft.epub",
        bytes: sampleEpub(),
      });
      const brokenParsed = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": brokenUpload.contentType,
        },
        payload: brokenUpload.body,
      });
      const brokenUrl = brokenParsed.headers.location ?? "";
      const brokenId = brokenUrl.split("/").pop();
      assert.ok(brokenId);
      await database.pool.query(
        `UPDATE book_upload_draft_sections
         SET plain_text = ' '
         WHERE draft_id = $1 AND ordinal = 1`,
        [brokenId],
      );
      const jobsBeforeFailure = (await database.pool.query("SELECT 1 FROM book_search_index")).rowCount;
      const beforeBrokenSave = await database.pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM books",
      );
      const brokenSave = await app.inject({
        method: "POST",
        url: `${brokenUrl}/save`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: reviewPayload(csrfToken, {
          title: "Invalid parsed content",
          author: "",
          year: "",
          description: "",
          tags: "",
        }),
      });
      assert.equal(brokenSave.statusCode, 400);
      assert.match(brokenSave.body, /недостаточно читаемого содержимого/);
      const afterBrokenSave = await database.pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM books",
      );
      assert.equal(
        afterBrokenSave.rows[0].count,
        beforeBrokenSave.rows[0].count,
      );
      assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, jobsBeforeFailure);
      const invalidCancel = await app.inject({
        method: "POST",
        url: `${brokenUrl}/cancel`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({ _csrf: "invalid-token" }).toString(),
      });
      assert.equal(invalidCancel.statusCode, 400);
      const validCancel = await app.inject({
        method: "POST",
        url: `${brokenUrl}/cancel`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({ _csrf: csrfToken }).toString(),
      });
      assert.equal(validCancel.statusCode, 303);

      const cancelUpload = multipartPayload(csrfToken, {
        filename: "cancel.epub",
        bytes: sampleEpub(),
      });
      const cancelParsed = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": cancelUpload.contentType,
        },
        payload: cancelUpload.body,
      });
      const cancelUrl = cancelParsed.headers.location ?? "";
      assert.match(cancelUrl, /^\/manage-books\/review\/[0-9a-f-]{36}$/i);
      const cancelCsrf = await app.inject({
        method: "POST",
        url: `${cancelUrl}/cancel`,
        headers: {
          cookie: librarianCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({ _csrf: csrfToken }).toString(),
      });
      assert.equal(cancelCsrf.statusCode, 303);
      assert.equal((await database.pool.query("SELECT 1 FROM book_search_index")).rowCount, jobsBeforeFailure);
      assert.equal(cancelCsrf.headers.location, "/manage-books/upload");

      const expiredUpload = multipartPayload(csrfToken, {
        filename: "expired.epub",
        bytes: sampleEpub(),
      });
      const expiredParsed = await app.inject({
        method: "POST",
        url: "/manage-books/upload",
        headers: {
          cookie: librarianCookie,
          "content-type": expiredUpload.contentType,
        },
        payload: expiredUpload.body,
      });
      const expiredUrl = expiredParsed.headers.location ?? "";
      const expiredId = expiredUrl.split("/").pop();
      assert.ok(expiredId);
      await database.pool.query(
        "UPDATE book_upload_drafts SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
        [expiredId],
      );
      const expiredPreview = await app.inject({
        method: "GET",
        url: expiredUrl,
        headers: { cookie: librarianCookie },
      });
      assert.equal(expiredPreview.statusCode, 404);

      const storedAfterFailures = await database.pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM books",
      );
      assert.equal(
        storedAfterFailures.rows[0].count,
        storedBeforeFailures.rows[0].count,
      );
    } finally {
      await limitedApp.close();
      await app.close();
      await database.close();
    }
  },
);
