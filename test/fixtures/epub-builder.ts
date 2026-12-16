import { strToU8, zipSync } from "fflate";

export function buildZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(files)) {
    entries[name] = typeof content === "string" ? strToU8(content) : content;
  }
  return zipSync(entries);
}

export function buildEpub(files: Record<string, string | Uint8Array>): Uint8Array {
  const entries: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
  };
  for (const [name, content] of Object.entries(files)) {
    if (name === "mimetype") {
      continue;
    }
    entries[name] = typeof content === "string" ? strToU8(content) : content;
  }
  return zipSync(entries);
}

export function containerXml(opfPath = "OEBPS/content.opf"): string {
  return `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="${opfPath}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
}

export function packageXml(): string {
  return `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Sample</dc:title>
    <dc:identifier id="bookid">sample</dc:identifier>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="chapter-1" href="chap1.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-2" href="chap2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter-1"/>
    <itemref idref="chapter-2"/>
  </spine>
</package>`;
}

export function sampleEpub(): Uint8Array {
  return buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": packageXml(),
    "OEBPS/chap1.xhtml":
      "<html><body><h1>Chapter One</h1><p>One</p></body></html>",
    "OEBPS/chap2.xhtml":
      "<html><body><h1>Chapter Two</h1><p>Two</p></body></html>",
  });
}

export function epubWithToc(kind: "nav" | "ncx"): Uint8Array {
  const nav = kind === "nav";
  const item = nav
    ? '<item id="toc" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>'
    : '<item id="toc" href="toc.ncx" media-type="application/x-dtbncx+xml"/>';
  return buildEpub({
    "META-INF/container.xml": containerXml(),
    "OEBPS/content.opf": `<package xmlns="http://www.idpf.org/2007/opf" version="${nav ? "3.0" : "2.0"}">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>Океанские экспедиции</dc:title><dc:creator>Анна Волкова</dc:creator>
      </metadata>
      <manifest>
        <item id="chapter" href="chap1.xhtml" media-type="application/xhtml+xml"/>
        ${item}
      </manifest>
      <spine${nav ? "" : ' toc="toc"'}><itemref idref="chapter"/></spine>
    </package>`,
    "OEBPS/chap1.xhtml":
      '<html><body><p>Пролог 📚</p><p id="one">Глава</p><p id="two">Подраздел</p></body></html>',
    [nav ? "OEBPS/nav.xhtml" : "OEBPS/toc.ncx"]: nav
      ? `<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
          <nav epub:type="toc"><ol><li><a href="chap1.xhtml#one">Глава</a>
            <ol><li><a href="chap1.xhtml#two">Подраздел</a></li></ol>
          </li></ol></nav></body></html>`
      : `<ncx><navMap><navPoint>
          <navLabel><text>Глава</text></navLabel><content src="chap1.xhtml#one"/>
          <navPoint><navLabel><text>Подраздел</text></navLabel><content src="chap1.xhtml#two"/></navPoint>
        </navPoint></navMap></ncx>`,
  });
}
