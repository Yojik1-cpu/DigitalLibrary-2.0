import assert from "node:assert/strict";
import test from "node:test";

import { parseEpub, plainTextFromXhtml } from "../src/import/epub-parser.js";
import { buildEpub, containerXml, packageXml, sampleEpub } from "./fixtures/epub-builder.js";

test("sections follow the spine and keep the manifest id", async () => {
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap2.xhtml": "<html><body><p>Two</p></body></html>",
    "OEBPS/chap1.xhtml": "<html><body><p>One</p></body></html>",
  });
  const parsed = await parseEpub("ordered.epub", epub);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.deepEqual(
    parsed.book.sections.map((section) => [section.id, section.plainText]),
    [
      ["chapter-1", "One"],
      ["chapter-2", "Two"],
    ],
  );
  assert.equal(parsed.book.title, "Sample");
  assert.equal(parsed.book.author, "");
  assert.equal(parsed.book.year, "");
  assert.equal(parsed.book.description, "");
  assert.deepEqual(parsed.book.tags, []);
});

test("metadata is read and missing fields stay empty", async () => {
  const opf = packageXml().replace(
    "<dc:title>Sample</dc:title>",
    `<dc:title>Sample</dc:title>
    <dc:creator>Ursula K. Le Guin</dc:creator>
    <dc:date>1969-03-01</dc:date>
    <dc:description>A winter journey</dc:description>
    <dc:subject>fiction</dc:subject>
    <dc:subject>winter</dc:subject>`,
  );
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": opf,
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
  });
  const parsed = await parseEpub("meta.epub", epub);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.equal(parsed.book.title, "Sample");
  assert.equal(parsed.book.author, "Ursula K. Le Guin");
  assert.equal(parsed.book.year, "1969");
  assert.equal(parsed.book.description, "A winter journey");
  assert.deepEqual(parsed.book.tags, ["fiction", "winter"]);
});

test("a blank title is kept so the preview can correct it", async () => {
  const opf = packageXml().replace("<dc:title>Sample</dc:title>", "<dc:title></dc:title>");
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": opf,
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
  });
  const parsed = await parseEpub("untitled.epub", epub);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.equal(parsed.book.title, "");
  assert.equal(parsed.book.sections.length, 2);
});

test("plain text is normalized and an empty section cannot be read", async () => {
  assert.equal(plainTextFromXhtml("<p>Hello&amp;  there</p>\n<p>Cafe\u0301</p>"), "Hello& there Café");
  const empty = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml": "<html><body><p>One</p></body></html>",
    "OEBPS/chap2.xhtml": "<html><body><p>   </p><script>secret</script></body></html>",
  });
  assert.deepEqual(await parseEpub("empty.epub", empty), { ok: false, error: "read" });
  assert.deepEqual(await parseEpub("song.mp3", sampleEpub()), { ok: false, error: "format" });
});
