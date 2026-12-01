import { XMLParser } from "fast-xml-parser";
import yauzl from "yauzl";
import { inspectEpub } from "./epub-container.js";

export type ParsedSection = {
  id: string;
  href: string;
  plainText: string;
};

export type ParsedBook = {
  title: string;
  author: string;
  year: string;
  description: string;
  tags: string[];
  sections: ParsedSection[];
};

export type ParsedEpub = { ok: true; book: ParsedBook } | { ok: false; error: "format" | "read" };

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

function decodeXmlText(value: string): string {
  const fromCode = (code: number) =>
    Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => fromCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, digits: string) => fromCode(Number.parseInt(digits, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// Manifest item id is the stable section id. Plain text is NFC, with tags removed,
// entities decoded, and whitespace collapsed to single spaces.
export function plainTextFromXhtml(xhtml: string): string {
  const withoutActive = xhtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const withoutTags = withoutActive.replace(/<[^>]+>/g, " ");
  return decodeXmlText(withoutTags).normalize("NFC").replace(/\s+/g, " ").trim();
}

function readZip(bytes: Buffer): Promise<Map<string, Buffer> | "read"> {
  return new Promise((resolve) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        resolve("read");
        return;
      }
      const entries = new Map<string, Buffer>();
      let settled = false;
      const finish = (value: Map<string, Buffer> | "read") => {
        if (settled) {
          return;
        }
        settled = true;
        zip.close();
        resolve(value);
      };
      zip.on("error", () => finish("read"));
      zip.on("end", () => finish(entries));
      zip.on("entry", (entry) => {
        if (entry.fileName.endsWith("/")) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finish("read");
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            if (!settled) {
              entries.set(entry.fileName, Buffer.concat(chunks));
              zip.readEntry();
            }
          });
          stream.on("error", () => finish("read"));
        });
      });
      zip.readEntry();
    });
  });
}

function metadataFrom(opf: Buffer): Omit<ParsedBook, "sections"> | "read" {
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

export async function parseEpub(filename: string, bytes: Uint8Array): Promise<ParsedEpub> {
  const inspected = await inspectEpub(filename, bytes);
  if (!inspected.ok) {
    return inspected;
  }
  const entries = await readZip(Buffer.from(bytes));
  if (entries === "read") {
    return { ok: false, error: "read" };
  }
  const opf = entries.get(inspected.opfPath);
  if (!opf) {
    return { ok: false, error: "read" };
  }
  const metadata = metadataFrom(opf);
  if (metadata === "read") {
    return { ok: false, error: "read" };
  }

  const sections: ParsedSection[] = [];
  for (const item of inspected.spine) {
    const xhtml = entries.get(item.href);
    if (!xhtml) {
      return { ok: false, error: "read" };
    }
    const plainText = plainTextFromXhtml(xhtml.toString("utf8"));
    if (plainText.length === 0) {
      return { ok: false, error: "read" };
    }
    sections.push({ id: item.id, href: item.href, plainText });
  }
  return { ok: true, book: { ...metadata, sections } };
}
