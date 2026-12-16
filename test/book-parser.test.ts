import test from "node:test";
import assert from "node:assert/strict";
import { parseBook } from "../src/import/book-parser.js";
import { uploadLimits } from "../src/import/limits.js";
import { sampleFb2 } from "./fixtures/fb2-builder.js";
import { buildZip, sampleEpub } from "./fixtures/epub-builder.js";

test("detects EPUB and FB2 by content regardless of filename", async () => {
  for (const [filename, bytes, title] of [
    ["book.epub", sampleFb2(), "Letter"],
    ["book.fb2", sampleEpub(), "Sample"],
    ["book", sampleFb2(), "Letter"],
    ["upload.dat", sampleEpub(), "Sample"],
  ] as const) {
    const result = await parseBook(filename, bytes);
    assert.ok(result.ok);
    assert.equal(result.book.title, title);
  }
});

test("rejects ordinary ZIP, foreign XML, broken ZIP and oversized uploads", async () => {
  const format = { ok: false, error: "format" };
  const read = { ok: false, error: "read" };
  assert.deepEqual(await parseBook("book.epub", buildZip({ "1.fb2": sampleFb2() })), format);
  assert.deepEqual(await parseBook("book.fb2", Buffer.from("<html/>")), format);
  assert.deepEqual(await parseBook("book.epub", Buffer.from("PK text")), format);
  assert.deepEqual(await parseBook("book.epub", Buffer.from("PK\x03x")), format);
  const brokenZip = Buffer.concat([Buffer.from([80, 75, 3, 4]), sampleFb2()]);
  assert.deepEqual(await parseBook("book.fb2", brokenZip), read);
  assert.deepEqual(await parseBook("book.fb2", Buffer.alloc(0)), read);
  for (const bytes of [sampleEpub(), sampleFb2()]) {
    assert.ok((await parseBook("book", bytes, { ...uploadLimits, maxCompressedBytes: bytes.length })).ok);
    const limits = { ...uploadLimits, maxCompressedBytes: bytes.length - 1 };
    assert.deepEqual(await parseBook("book", bytes, limits), read);
  }
});
