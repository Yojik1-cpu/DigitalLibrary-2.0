import { XMLParser } from "fast-xml-parser";
import { checkedXmlSource, resolveArchivePath, type LoadedEpub } from "./epub-container.js";
import type { UploadLimits } from "./limits.js";

export type ParsedTocEntry = {
  sectionOrdinal: number;
  title: string;
  anchor: string | null;
  offset: number;
  depth: number;
};

type XmlPart = {
  [tag: string]: XmlPart[] | Record<string, string> | string | undefined;
  ":@"?: Record<string, string>;
  "#text"?: string;
};
type TocLink = { href: string; title: string; depth: number };
export type SectionPositions = { ordinal: number; anchors: ReadonlyMap<string, number> };

const orderedXml = new XMLParser({
  ignoreAttributes: false,
  preserveOrder: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: false,
  maxNestedTags: 100,
});

function children(part: XmlPart | undefined, tag: string): XmlPart[] {
  const entries = part?.[tag];
  return Array.isArray(entries) ? entries : [];
}

function findChild(entries: XmlPart[], tag: string): XmlPart | undefined {
  return entries.find((entry) => Array.isArray(entry[tag]));
}

function elementChildren(part: XmlPart): XmlPart[] {
  return Object.values(part).find(Array.isArray) ?? [];
}

function elementText(entries: XmlPart[]): string {
  return entries.map((entry) => entry["#text"] ?? elementText(elementChildren(entry))).join("");
}

function tocNav(entries: XmlPart[]): XmlPart | undefined {
  for (const entry of entries) {
    const type = entry[":@"]?.["@_type"];
    if (entry.nav && type?.split(/\s+/).includes("toc")) return entry;
    const nested = tocNav(elementChildren(entry));
    if (nested) return nested;
  }
}

function* navLinks(entries: XmlPart[], depth = 0): Generator<TocLink> {
  for (const entry of entries) {
    const items = children(entry, "li");
    const link = findChild(items, "a");
    if (link?.[":@"]?.["@_href"] !== undefined) {
      yield { href: link[":@"]["@_href"], title: elementText(children(link, "a")), depth };
    }
    yield* navLinks(children(findChild(items, "ol"), "ol"), depth + 1);
  }
}

function* ncxLinks(entries: XmlPart[], depth = 0): Generator<TocLink> {
  for (const entry of entries) {
    const point = children(entry, "navPoint");
    const href = findChild(point, "content")?.[":@"]?.["@_src"];
    if (href !== undefined) {
      const label = children(findChild(point, "navLabel"), "navLabel");
      yield { href, title: elementText(children(findChild(label, "text"), "text")), depth };
    }
    yield* ncxLinks(point, depth + 1);
  }
}

function readLinks(bytes: Buffer, isNav: boolean, limits: UploadLimits): Iterable<TocLink> | "read" {
  const xml = checkedXmlSource(bytes, limits);
  if (xml === null) return "read";
  let entries: XmlPart[];
  try {
    entries = orderedXml.parse(xml);
  } catch {
    return "read";
  }
  if (isNav) {
    const nav = children(tocNav(entries), "nav");
    return navLinks(children(findChild(nav, "ol"), "ol"));
  }
  const ncx = children(findChild(entries, "ncx"), "ncx");
  return ncxLinks(children(findChild(ncx, "navMap"), "navMap"));
}

function tocReference(tocPath: string, href: string) {
  const [resource, ...fragmentParts] = href.split("#");
  const pathname = resource.split("?", 1)[0];
  const path = pathname ? resolveArchivePath(tocPath, pathname) : tocPath;
  const fragment = fragmentParts.join("#");
  try {
    return { path, anchor: fragment ? decodeURIComponent(fragment) : null };
  } catch {
    return null;
  }
}

function linkPosition(
  tocPath: string,
  href: string,
  sections: ReadonlyMap<string, SectionPositions>,
) {
  const reference = tocReference(tocPath, href);
  if (!reference?.path) return null;
  const section = sections.get(reference.path);
  if (!section) return null;
  const { anchor } = reference;
  const offset = anchor === null ? 0 : section.anchors.get(anchor);
  return offset === undefined ? null : { sectionOrdinal: section.ordinal, offset, anchor };
}

export function readContents(
  epub: Extract<LoadedEpub, { ok: true }>,
  positions: ReadonlyMap<string, SectionPositions>,
  limits: UploadLimits,
): ParsedTocEntry[] | "read" {
  const toc: ParsedTocEntry[] = [];
  const path = epub.navPath ?? epub.ncxPath;
  if (!path) return toc;
  const file = epub.files.get(path);
  if (!file) return "read";
  const links = readLinks(file, epub.navPath !== null, limits);
  if (links === "read") return "read";
  for (const { href, title: label, depth } of links) {
    const title = label.normalize("NFC").replace(/\s+/g, " ").trim();
    const position = linkPosition(path, href.trim(), positions);
    if (title && position) toc.push({ ...position, title, depth });
  }
  return toc;
}
