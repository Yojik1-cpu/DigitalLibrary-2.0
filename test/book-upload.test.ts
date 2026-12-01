import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { csrfTokenForSession } from "../src/http/forms.js";
import { uploadLimits } from "../src/import/limits.js";
import { createTestDatabase } from "./database.js";
import { buildZip, sampleEpub } from "./fixtures/epub-builder.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-upload-test-secret";
const attachmentPath = process.env.TEST_EPUB_PATH;

type MultipartFile = {
  filename: string;
  bytes: Uint8Array;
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

test(
  "librarians upload EPUB content transactionally; readers and invalid uploads are rejected",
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
                ('upload-reader', 'unused', 'reader')
         RETURNING id, role`,
      );
      const librarianId = users.rows.find((user) => user.role === "librarian")?.id;
      const readerId = users.rows.find((user) => user.role === "reader")?.id;
      assert.ok(librarianId);
      assert.ok(readerId);
      const librarianToken = createSessionToken(librarianId, sessionSecret);
      const readerToken = createSessionToken(readerId, sessionSecret);
      const librarianCookie = `dl_session=${librarianToken}`;
      const readerCookie = `dl_session=${readerToken}`;
      const csrfToken = csrfTokenForSession(librarianToken, sessionSecret);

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

      const files: MultipartFile[] = [
        { filename: "sample.epub", bytes: sampleEpub() },
      ];
      if (attachmentPath) {
        files.push({
          filename: path.basename(attachmentPath),
          bytes: await readFile(attachmentPath),
        });
      }

      for (const file of files) {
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
        assert.match(uploaded.headers.location ?? "", /^\/books\/\d+$/);
        const bookId = uploaded.headers.location?.split("/").pop();
        assert.ok(bookId);

        const books = await database.pool.query<{
          title: string;
          author: string | null;
        }>("SELECT title, author FROM books WHERE id = $1", [bookId]);
        assert.equal(books.rowCount, 1);
        assert.ok(books.rows[0].title.trim());

        const sections = await database.pool.query<{
          ordinal: number;
          plain_text: string;
          safe_html: string;
        }>(
          "SELECT ordinal, plain_text, safe_html FROM sections WHERE book_id = $1 ORDER BY ordinal",
          [bookId],
        );
        assert.ok(sections.rows.length > 0);
        assert.ok(sections.rows.every((section) => section.plain_text.trim()));
        assert.doesNotMatch(
          sections.rows.map((section) => section.safe_html).join(" "),
          /<script|onerror=|javascript:/i,
        );

        const card = await app.inject({
          method: "GET",
          url: uploaded.headers.location,
          headers: { cookie: librarianCookie },
        });
        assert.equal(card.statusCode, 200);
        assert.ok(card.body.includes(books.rows[0].title));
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
      assert.match(invalidUpload.body, /не является EPUB-книгой/);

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

      const storedAfterFailures = await database.pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM books",
      );
      assert.equal(storedAfterFailures.rows[0].count, storedBeforeFailures.rows[0].count);
    } finally {
      await limitedApp.close();
      await app.close();
      await database.close();
    }
  },
);
