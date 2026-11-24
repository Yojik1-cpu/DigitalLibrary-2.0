import assert from "node:assert/strict";
import test from "node:test";

import { cleanSectionHtml } from "../src/import/epub-content.js";
import { plainTextFromXhtml } from "../src/import/epub-parser.js";

const baseFile = "OEBPS/chap.xhtml";

test("active content is removed and the visible text stays", () => {
  const cleaned = cleanSectionHtml(
    `<p onclick="alert(1)">Hi</p><script>alert(1)</script><a href="javascript:alert(1)">link</a><svg><script>alert(1)</script></svg>`,
    new Map(),
    baseFile,
  );
  assert.equal(cleaned.plainText, "Hi link");
  assert.equal(plainTextFromXhtml(cleaned.safeHtml), cleaned.plainText);
  assert.doesNotMatch(cleaned.safeHtml, /script|onclick|javascript:|svg/i);
});

test("text stays when an image is missing and a local image is kept", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const files = new Map<string, Buffer>([["OEBPS/images/pic.png", png]]);
  const cleaned = cleanSectionHtml(
    `<p>Before</p><img src="gone.png" alt="missing"><img src="images/pic.png" alt="pic"><img src="https://evil.example/a.png"><p>After</p>`,
    files,
    baseFile,
  );
  assert.equal(cleaned.plainText, "Before After");
  assert.equal(plainTextFromXhtml(cleaned.safeHtml), cleaned.plainText);
  assert.equal(cleaned.images.length, 1);
  assert.equal(cleaned.images[0]?.sourcePath, "OEBPS/images/pic.png");
  assert.equal(cleaned.images[0]?.mediaType, "image/png");
  assert.equal(cleaned.images[0]?.content.compare(png), 0);
  assert.match(cleaned.safeHtml, /src="images\/OEBPS\/images\/pic\.png"/);
  assert.equal(cleaned.safeHtml.match(/<img/g)?.length, 1);
});

test("unicode offsets in the plain text match the cleaned html", () => {
  const cleaned = cleanSectionHtml("<p>A🙂B Café</p>", new Map(), baseFile);
  assert.equal(plainTextFromXhtml(cleaned.safeHtml), cleaned.plainText);
  assert.equal(cleaned.plainText.indexOf("B"), 3);
  assert.equal(cleaned.plainText.charCodeAt(cleaned.plainText.indexOf("C")), "C".charCodeAt(0));
  assert.equal(cleaned.plainText.includes("Café"), true);
});
