import assert from "node:assert/strict";
import test from "node:test";

import { uploadLimits } from "../src/import/limits.js";
import { inspectEpub, loadEpub } from "../src/import/epub-container.js";
import {
  buildEpub,
  buildZip,
  containerXml,
  packageXml,
  sampleEpub,
} from "./fixtures/epub-builder.js";

test("a package document and spine are accepted and archive entries are available", async () => {
  const result = await inspectEpub("sample.epub", sampleEpub());
  assert.deepEqual(result, {
    ok: true,
    opfPath: "OEBPS/content.opf",
    spine: [
      { id: "chapter-1", href: "OEBPS/chap1.xhtml" },
      { id: "chapter-2", href: "OEBPS/chap2.xhtml" },
    ],
  });
  const loaded = await loadEpub("sample.epub", sampleEpub());
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.files.has("OEBPS/chap1.xhtml"), true);
  }
});

test("extension and EPUB container signature are validated", async () => {
  assert.deepEqual(
    await inspectEpub("song.mp3", Buffer.from("not an epub")),
    { ok: false, error: "format" },
  );
  assert.deepEqual(
    await inspectEpub("notes.zip", buildZip({ "hello.txt": "hello" })),
    { ok: false, error: "format" },
  );
  assert.deepEqual(
    await inspectEpub(
      "book.epub",
      buildZip({ "hello.txt": "hello" }),
    ),
    { ok: false, error: "format" },
  );
});

test("a broken package document is a read error", async () => {
  const broken = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": "this is not xml",
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
  });
  assert.deepEqual(await inspectEpub("broken.epub", broken), { ok: false, error: "read" });
});

test("archive size, expansion, traversal, and XML entities are bounded or rejected", async () => {
  const bomb = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": new Uint8Array(200_000),
  });
  const traversed = buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml().replace(
      'href="chap1.xhtml"',
      'href="../secret.txt"',
    ),
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
    "../secret.txt": "secret",
  });
  const entity = buildEpub({
    "META-INF/container.xml": `<?xml version="1.0"?>
<!DOCTYPE container [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml": "<p>One</p>",
    "OEBPS/chap2.xhtml": "<p>Two</p>",
  });

  assert.deepEqual(
    await inspectEpub("large.epub", sampleEpub(), {
      ...uploadLimits,
      maxCompressedBytes: 10,
    }),
    { ok: false, error: "read" },
  );
  assert.deepEqual(
    await inspectEpub("bomb.epub", bomb, {
      ...uploadLimits,
      maxUncompressedBytes: 1000,
    }),
    { ok: false, error: "read" },
  );
  assert.deepEqual(await inspectEpub("escape.epub", traversed), {
    ok: false,
    error: "read",
  });
  assert.deepEqual(await inspectEpub("entity.epub", entity), {
    ok: false,
    error: "read",
  });
});
