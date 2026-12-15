import { XMLParser } from "fast-xml-parser";
import { cleanSectionHtml, type LocalImage } from "./epub-content.js";
import { loadEpub } from "./epub-container.js";
import { readContents, type ParsedTocEntry, type SectionPositions } from "./epub-toc.js";
import { uploadLimits, type UploadLimits } from "./limits.js";
import { plainTextFromXhtml } from "./epub-text.js";

export type ParsedSection = {
  id: string;
  href: string;
  title: string | null;
  plainText: string;
  safeHtml: string;
  images: LocalImage[];
};

export type ParsedBook = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string[];
  sections: ParsedSection[];
  toc: ParsedTocEntry[];
};

export type ParsedEpub =
  | { ok: true; book: ParsedBook }
  | { ok: false; error: "format" | "read" };

type XmlNode = Record<string, unknown>;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
});

function isNode(value: unknown): value is XmlNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textValue(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return textValue(value[0]);
  }
  if (isNode(value) && typeof value["#text"] === "string") {
    return value["#text"].trim();
  }
  return "";
}

function textValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items.map((item) => textValue(item)).filter((item) => item.length > 0);
}

function metadataFrom(opf: Buffer): Omit<ParsedBook, "sections" | "toc"> | "read" {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(opf.toString("utf8"));
  } catch {
    return "read";
  }
  if (!isNode(parsed) || !isNode(parsed.package) || !isNode(parsed.package.metadata)) {
    return "read";
  }
  const metadata = parsed.package.metadata;
  const date = textValue(metadata["dc:date"]);
  const year = date.match(/\d{4}/)?.[0] ?? "";
  return {
    title: textValue(metadata["dc:title"]),
    author: textValue(metadata["dc:creator"]),
    year,
    description: textValue(metadata["dc:description"]),
    tags: textValues(metadata["dc:subject"]),
  };
}

function sectionTitle(safeHtml: string): string | null {
  const heading = safeHtml.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1];
  if (!heading) {
    return null;
  }
  return plainTextFromXhtml(heading) || null;
}

export async function parseEpub(
  filename: string,
  bytes: Uint8Array,
  limits: UploadLimits = uploadLimits,
): Promise<ParsedEpub> {
  const loaded = await loadEpub(filename, bytes, limits);
  if (!loaded.ok) {
    return loaded;
  }
  const opf = loaded.files.get(loaded.opfPath);
  if (!opf) {
    return { ok: false, error: "read" };
  }
  const metadata = metadataFrom(opf);
  if (metadata === "read") {
    return { ok: false, error: "read" };
  }

  const sections: ParsedSection[] = [];
  const positions = new Map<string, SectionPositions>();
  for (const item of loaded.spine) {
    const xhtml = loaded.files.get(item.href);
    if (!xhtml) {
      return { ok: false, error: "read" };
    }
    const cleaned = cleanSectionHtml(
      xhtml.toString("utf8"),
      loaded.files,
      item.href,
    );
    if (!cleaned.plainText) {
      return { ok: false, error: "read" };
    }
    if (!positions.has(item.href)) {
      positions.set(item.href, { ordinal: sections.length + 1, anchors: cleaned.anchors });
    }
    sections.push({
      id: item.id,
      href: item.href,
      title: sectionTitle(cleaned.safeHtml),
      plainText: cleaned.plainText,
      safeHtml: cleaned.safeHtml,
      images: cleaned.images,
    });
  }
  const toc = readContents(loaded, positions, limits);
  if (toc === "read") return { ok: false, error: "read" };
  if (toc.length === 0) {
    for (const [index, section] of sections.entries()) {
      if (section.title) {
        toc.push({ sectionOrdinal: index + 1, title: section.title, anchor: null, offset: 0, depth: 0 });
      }
    }
  }
  return { ok: true, book: { ...metadata, sections, toc } };
}

export { plainTextFromXhtml };
