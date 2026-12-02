import assert from "node:assert/strict";
import test from "node:test";

import { parseEpub, plainTextFromXhtml } from "../src/import/epub-parser.js";
import {
  buildEpub,
  containerXml,
  packageXml,
  sampleEpub,
} from "./fixtures/epub-builder.js";

test("metadata, spine sections, headings, and clean markup are parsed", async () => {
  const opf = packageXml().replace(
    "<dc:title>Sample</dc:title>",
    `<dc:title>Sample</dc:title>
    <dc:creator>Fyodor Dostoevsky</dc:creator>
    <dc:date>1848-01-01</dc:date>
    <dc:description>A winter story</dc:description>
    <dc:subject>fiction</dc:subject>
    <dc:subject>winter</dc:subject>`,
  );
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": opf,
    "OEBPS/chap2.xhtml": "<h2>Chapter Two</h2><p>More text</p>",
    "OEBPS/chap1.xhtml":
      '<h1 id="chapter-one">Chapter One</h1><p onclick="evil()">Text</p><script>evil()</script>',
  });
  const parsed = await parseEpub("meta.epub", epub);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.equal(parsed.book.title, "Sample");
  assert.equal(parsed.book.author, "Fyodor Dostoevsky");
  assert.equal(parsed.book.year, "1848");
  assert.equal(parsed.book.description, "A winter story");
  assert.deepEqual(parsed.book.tags, ["fiction", "winter"]);
  assert.deepEqual(
    parsed.book.sections.map((section) => [section.id, section.title, section.plainText]),
    [
      ["chapter-1", "Chapter One", "Chapter One Text"],
      ["chapter-2", "Chapter Two", "Chapter Two More text"],
    ],
  );
  assert.doesNotMatch(parsed.book.sections[0].safeHtml, /onclick|script|evil/);
});

test("missing metadata stays blank so the preview can supply a title", async () => {
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml().replace("<dc:title>Sample</dc:title>", "<dc:title></dc:title>"),
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
  });
  const parsed = await parseEpub("untitled.epub", epub);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  assert.equal(parsed.book.title, "");
  assert.equal(parsed.book.author, "");
  assert.equal(parsed.book.year, "");
  assert.equal(parsed.book.description, "");
  assert.deepEqual(parsed.book.tags, []);
  assert.equal(parsed.book.sections.length, 2);
});

test("section text is Unicode-normalized and empty sections are rejected", async () => {
  assert.equal(
    plainTextFromXhtml("<p>Hello&amp;  there</p>\n<p>Cafe\u0301</p>"),
    "Hello& there Café",
  );
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>   </p><script>secret</script>",
  });
  assert.deepEqual(await parseEpub("empty.epub", epub), {
    ok: false,
    error: "read",
  });
  assert.equal((await parseEpub("song.mp3", sampleEpub())).ok, false);
});

test("local images are retained and external images are dropped", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const epub = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml":
      '<h1>Chapter</h1><p>Text</p><img src="images/pic.png"><img src="https://example.test/x.png">',
    "OEBPS/chap2.xhtml": "<p>More</p>",
    "OEBPS/images/pic.png": png,
  });
  const parsed = await parseEpub("images.epub", epub);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.book.sections[0].images.length, 1);
    assert.equal(parsed.book.sections[0].images[0].sourcePath, "OEBPS/images/pic.png");
    assert.match(parsed.book.sections[0].safeHtml, /src="images\/OEBPS\/images\/pic\.png"/);
    assert.doesNotMatch(parsed.book.sections[0].safeHtml, /example\.test/);
  }
});
