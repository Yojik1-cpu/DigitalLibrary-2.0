import assert from "node:assert/strict";
import test from "node:test";

import { parseEpub } from "../src/import/epub-parser.js";
import { epubWithToc, sampleEpub } from "./fixtures/epub-builder.js";

for (const kind of ["nav", "ncx"] as const) {
  test(kind + " resolves two contents entries in the same section", async () => {
    const result = await parseEpub("chapters.epub", epubWithToc(kind));
    assert.ok(result.ok);
    assert.deepEqual(result.book.toc, [
      { title: "Глава", sectionOrdinal: 1, anchor: "one", offset: "Пролог 📚 ".length, depth: 0 },
      { title: "Подраздел", sectionOrdinal: 1, anchor: "two", offset: "Пролог 📚 Глава ".length, depth: 1 },
    ]);
    assert.equal(result.book.sections[0].plainText, "Пролог 📚 Глава Подраздел");
    assert.doesNotMatch(result.book.sections[0].safeHtml, /data-epub-anchor/);
  });
}

test("missing navigation falls back to spine headings", async () => {
  const result = await parseEpub("sample.epub", sampleEpub());
  assert.ok(result.ok);
  assert.deepEqual(result.book.toc, [
    { title: "Chapter One", sectionOrdinal: 1, anchor: null, offset: 0, depth: 0 },
    { title: "Chapter Two", sectionOrdinal: 2, anchor: null, offset: 0, depth: 0 },
  ]);
});
