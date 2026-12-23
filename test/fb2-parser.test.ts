import test from "node:test";
import assert from "node:assert/strict";
import { sampleFb2 } from "./fixtures/fb2-builder.js";
import { parseFb2 } from "../src/import/fb2-parser.js";
import { uploadLimits } from "../src/import/limits.js";

test("FB2 preserves translation identity, reading order and TOC", () => {
  const result = parseFb2(sampleFb2());
  assert.ok(result.ok);
  const { book } = result;
  assert.equal(book.title, "Letter");
  assert.equal(book.author, "Ann Lee");
  assert.deepEqual(book.toc.map(t => [t.title, t.depth]), [["One", 0], ["Two", 1]]);
  assert.deepEqual(book.toc.map(t => [t.sectionOrdinal, t.offset]), [[1, 0], [2, 0]]);
  assert.deepEqual(book.sections.map(s => s.href), ["section-1.xhtml", "section-2.xhtml"]);
  const text = book.sections.map(s => s.plainText).join("\n");
  assert.match(text, /Look here\.[\s\S]*End\./);
  assert.equal(text.split("End.").length, 2);
  assert.doesNotMatch(JSON.stringify(book), /Письмо/);
});

const xml = sampleFb2().toString();

function parsed(bytes: Uint8Array) {
  const result = parseFb2(bytes);
  assert.ok(result.ok);
  return result.book;
}

test("decodes UTF BOMs, declared WIN-1251 and prefixed FictionBook", () => {
  const unicode = xml.replace("Letter", "Зима 😀");
  const utf16 = Buffer.from('\ufeff<?xml version="1.0" encoding="UTF-16"?>' + unicode, "utf16le");
  for (const data of [Buffer.from("\ufeff" + unicode), utf16, Buffer.from(utf16).swap16()]) {
    assert.equal(parsed(data).title, "Зима 😀");
  }
  const legacy = '<?xml version="1.0" encoding="WIN-1251"?>' +
    xml.replace("Письмо", "Original").replace("Letter", "\xc7\xe8\xec\xe0");
  assert.equal(parsed(Buffer.from(legacy, "latin1")).title, "Зима");
  const declared = '<?xml version="1.0" encoding="UTF8"?><?book sample?>';
  assert.equal(parsed(Buffer.from(declared + unicode)).title, "Зима 😀");
  const prefixed = xml.replaceAll(/<(\/?)([a-zA-Z])/g, "<$1fb:$2").replace("xmlns=", "xmlns:fb=");
  assert.equal(parsed(Buffer.from(prefixed)).title, "Letter");
});

test("uses title-info metadata and authors in order, never source or translator", () => {
  const book = parsed(Buffer.from(xml.replace("<book-title>Letter", [
    "<author><nickname>Joe</nickname></author>",
    "<translator><nickname>Translator</nickname></translator>",
    '<date value="1998-06-03">June</date><genre>sf</genre><genre>prose</genre>',
    "<annotation><p>First &amp; second.</p><p>Last.</p></annotation><book-title>Letter",
  ].join("")).replace("<src-title-info>", "<src-title-info><genre>original</genre>")));
  assert.equal(book.author, "Ann Lee, Joe");
  assert.equal(book.year, "1998");
  assert.equal(book.description, "First & second. Last.");
  assert.deepEqual(book.tags, ["sf", "prose"]);
  const published = xml.replace("</description>", "<publish-info><year>2014</year></publish-info></description>");
  assert.equal(parsed(Buffer.from(published)).year, "2014");
  assert.equal(parsed(Buffer.from(published.replace("</title-info>", "<date>May 2010</date></title-info>"))).year, "2010");
});

test("empty parent targets its child, then resumes prose, poetry and notes once", () => {
  const content = xml.replace(/<body>[\s\S]*<\/body>/, [
    "<body><section><title><p>Group</p></title>",
    "<section><title><p>Child</p></title><p>Before</p></section>",
    '<p>After<a l:href="#note">1</a></p>',
    "<poem><stanza><v>Verse A</v><v>Verse B</v></stanza></poem></section></body>",
    '<body name="notes"><section id="note"><p>Note text</p></section></body>',
  ].join(""));
  const book = parsed(Buffer.from(content));
  assert.deepEqual(book.toc.map(t => [t.title, t.sectionOrdinal, t.depth]),
    [["Group", 1, 0], ["Child", 1, 1]]);
  assert.deepEqual(book.sections.map(s => s.plainText),
    ["Child Before", "After1 Verse A Verse B", "Note text"]);
  assert.match(book.sections[1].safeHtml, /<p>Verse A<\/p>.*<p>Verse B<\/p>/);
  assert.equal(book.sections[1].title, null);
});

test("keeps a body heading, subtitle and text after a nested section in order", () => {
  const body = xml.replace("<body>", "<body><title><p>Story</p></title>")
    .replace("</body>", "<subtitle>Postscript</subtitle><empty-line/><p>Bye.</p></body>");
  const book = parsed(Buffer.from(body));
  assert.deepEqual(book.toc.map(t => [t.title, t.depth]), [["Story", 0], ["One", 1], ["Two", 2]]);
  assert.equal(book.sections.at(-1)?.plainText, "Postscript Bye.");
  assert.match(book.sections.at(-1)!.safeHtml, /<h2>Postscript<\/h2><br\s*\/?>/);
});

test("keeps local images and inline emphasis, excludes remote and executable content", () => {
  const book = parsed(Buffer.from(xml.replace("End.", [
    '<image l:href="https://invalid.example/a.png"/><script>bad()</script>',
    '<a l:href="https://invalid.example/">Link</a> &lt;script&gt; &#x1F600;',
  ].join(""))));
  const [first, second] = book.sections;
  assert.match(first.safeHtml, /^<h2>One<\/h2>/);
  assert.match(first.safeHtml, /<em>here<\/em>/);
  assert.equal(first.images.length, 1);
  assert.equal(first.images[0].mediaType, "image/png");
  assert.equal(first.images[0].sourcePath, "image-1.png");
  assert.ok(first.safeHtml.includes('src="images/' + first.images[0].sourcePath + '"'));
  assert.doesNotMatch(second.safeHtml, /invalid\.example|bad\(\)|<script/);
  assert.match(second.plainText, /Link <script> 😀/);
  assert.equal(second.images.length, 0);
  const foreign = xml.replace('<image l:href="#pic"/>',
    '<image/><image xmlns:l="urn:other" l:href="#pic"/><image l:title="#pic"/>');
  assert.equal(parsed(Buffer.from(foreign)).sections[0].images.length, 0);
  const scoped = xml.replace('<image l:href="#pic"/>', '<image xmlns:l="urn:other" l:href="#pic"/><image l:href="#pic"/>');
  assert.equal(parsed(Buffer.from(scoped)).sections[0].images.length, 1);
});

test("keeps archived WebP with legacy JPEG/PNG labels without accepting other mismatches", () => {
  const webp = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
  function withImage(data: Buffer, mime = "image/jpeg") {
    return Buffer.from(xml.replace("image/png", mime).replace(/iVBOR\S+/, data.toString("base64")));
  }
  for (const mime of ["image/jpeg", "image/jpg", "image/png"]) {
    const section = parsed(withImage(webp, mime)).sections[0];
    assert.equal(section.images[0].mediaType, "image/webp");
    assert.deepEqual(section.images[0].content, webp);
    assert.match(section.safeHtml, /src="images\/image-1\.webp"/);
  }
  assert.equal(parseFb2(withImage(webp, "image/gif")).ok, false);
  assert.equal(parseFb2(withImage(webp, "application/octet-stream")).ok, false);
  const wrongLength = Buffer.from(webp);
  wrongLength.writeUInt32LE(webp.length, 4);
  assert.equal(parseFb2(withImage(wrongLength)).ok, false);
  const malformed = Buffer.from(webp);
  malformed.write("JUNK", 12);
  assert.equal(parseFb2(withImage(malformed)).ok, false);
  const empty = Buffer.from(webp);
  empty.writeUInt32LE(0, 16);
  assert.equal(parseFb2(withImage(empty)).ok, false);
  const truncated = Buffer.from(webp.subarray(0, -2));
  assert.equal(parseFb2(withImage(truncated)).ok, false);
  truncated.writeUInt32LE(truncated.length - 8, 4);
  assert.equal(parseFb2(withImage(truncated)).ok, false);
});

test("allows a novel larger than the EPUB XML limit but enforces file and binary limits", () => {
  const large = Buffer.from(xml.replace("End.", "a".repeat(uploadLimits.maxXmlBytes + 1)));
  assert.ok(parsed(large).sections[1].plainText.length > uploadLimits.maxXmlBytes);
  const twoImages = Buffer.from(xml.replace("</FictionBook>",
    xml.slice(xml.indexOf("<binary")).replace('id="pic"', 'id="pic2"')));
  const size = parsed(sampleFb2()).sections[0].images[0].content.length;
  assert.ok(parseFb2(twoImages, {
    ...uploadLimits, maxEntries: 2, maxUncompressedBytes: 2 * size, maxCompressedBytes: twoImages.length,
  }).ok);
  for (const [bytes, limits] of [
    [large, { maxCompressedBytes: large.length - 1 }],
    [twoImages, { maxEntries: 1 }],
    [twoImages, { maxUncompressedBytes: 2 * size - 1 }],
  ] as const) {
    assert.deepEqual(parseFb2(bytes, { ...uploadLimits, ...limits }), { ok: false, error: "read" });
  }
});

test("rejects foreign roots and corrupt or unreadable books without a draft", () => {
  for (const other of ["<html/>", xml.replace("gribuser.ru", "invalid.example"),
    "<wrapper>" + xml + "</wrapper>"]) {
    assert.deepEqual(parseFb2(Buffer.from(other)), { ok: false, error: "format" });
  }
  for (const invalid of [
    xml.slice(0, -20), "<!DOCTYPE FictionBook>" + xml, '<!ENTITY x "a">' + xml,
    '<?xml version="1.0" encoding="latin1"?>' + xml,
    '\ufeff<?xml version="1.0" encoding="windows-1251"?>' + xml,
    '\ufeff<?xml version="1.0" encoding="UTF-16"?>' + xml,
    xml.replace("Letter", "  "), xml.replace(/<body>[\s\S]*<\/body>/, "<body><section><title><p>Only</p></title></section></body>"),
    xml.replace(/<body>[\s\S]*<\/body>/, '<body><image l:href="#pic"/></body>'),
    xml.replace("image/png", "image/jpeg"), xml.replace("iVBOR", "!VBOR"),
    xml.replace("iVBOR", "aVBOR"), xml.replace('id="pic"', ""),
    xml.replace("</FictionBook>", xml.slice(xml.indexOf("<binary"))),
  ]) {
    assert.deepEqual(parseFb2(Buffer.from(invalid)), { ok: false, error: "read" });
  }
  const invalidUtf8 = sampleFb2();
  invalidUtf8[invalidUtf8.indexOf("Letter")] = 0xff;
  assert.deepEqual(parseFb2(invalidUtf8), { ok: false, error: "read" });
});
