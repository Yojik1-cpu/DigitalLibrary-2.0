import { XMLParser, XMLValidator } from "fast-xml-parser";
import { escapeHtml } from "../views.js";
import { cleanSectionHtml } from "./epub-content.js";
import type { ParsedBook, ParsedEpub } from "./epub-parser.js";
import { plainTextFromXhtml } from "./epub-text.js";
import { uploadLimits, type UploadLimits } from "./limits.js";

const fbNamespace = "http://www.gribuser.ru/xml/fictionbook/2.0";
const ordered = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  parseTagValue: false,
  trimValues: false,
  htmlEntities: true,
  maxNestedTags: 100,
});

function declaredEncoding(head: string) {
  const name = head.match(/^\s*<\?xml\s[^?]*encoding\s*=\s*["']([^"']+)/i)?.[1]?.toLowerCase();
  if (name === "utf8") return "utf-8";
  if (name && /^(win-?1251|cp1251)$/.test(name)) return "windows-1251";
  return name;
}

function encodingFor(head: string) {
  if (head.startsWith("\xff\xfe")) return "utf-16le";
  if (head.startsWith("\xfe\xff")) return "utf-16be";
  if (head.startsWith("\xef\xbb\xbf")) return "utf-8";
  return declaredEncoding(head) ?? "utf-8";
}

function decodeFb2(bytes: Uint8Array) {
  const encoding = encodingFor(Buffer.from(bytes.subarray(0, 512)).toString("latin1"));
  if (!["utf-8", "utf-16le", "utf-16be", "windows-1251"].includes(encoding)) {
    throw Error("Unsupported FB2 encoding");
  }
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const declared = declaredEncoding(xml.slice(0, 512));
  if (declared && declared !== encoding && !(declared === "utf-16" && encoding.startsWith("utf-16"))) {
    throw Error("Conflicting FB2 encoding");
  }
  return xml;
}

type Part = {
  [tag: string]: Part[] | Record<string, string> | string | undefined;
  ":@"?: Record<string, string>;
  "#text"?: string;
};

function tag(node: Part) {
  return Object.keys(node).find(key => key !== ":@")!;
}

function children(node?: Part): Part[] {
  const parts = node?.[tag(node)];
  return Array.isArray(parts) ? parts : [];
}

function child(node: Part | undefined, name: string) {
  return children(node).find(part => tag(part) === name);
}

function namespaces(attrs: Record<string, string>, inherited: Record<string, string>) {
  let scope = inherited;
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "@_xmlns" || key.startsWith("@_xmlns:")) {
      if (scope === inherited) scope = { ...inherited };
      scope[key] = value;
    }
  }
  return scope;
}

// Keep namespace bindings scoped to their element before using local names.
function normalize(node: Part, inherited: Record<string, string>): boolean {
  const name = tag(node);
  if (name === "#text") return true;
  const attrs = node[":@"] ?? {};
  const scope = namespaces(attrs, inherited);
  const colon = name.indexOf(":");
  const ns = colon < 0 ? "@_xmlns" : "@_xmlns:" + name.slice(0, colon);
  if (scope[ns] !== fbNamespace) return false;
  const content = children(node).filter(part => normalize(part, scope));
  const local = name.slice(colon + 1);
  delete node[name];
  node[local] = content;
  if (local === "image") {
    for (const key of Object.keys(attrs)) {
      if (key.endsWith(":href") && scope["@_xmlns:" + key.slice(2, -5)] === "http://www.w3.org/1999/xlink") {
        attrs["@_href"] = attrs[key];
      }
    }
  }
  return true;
}

function text(node?: Part): string {
  return node?.["#text"] ?? children(node).map(text).join("");
}

function label(node?: Part) {
  const paragraphs = children(node).filter(part => tag(part) === "p");
  const value = paragraphs.length ? paragraphs.map(text).join(" ") : text(node);
  return value.replace(/\s+/g, " ").trim();
}

function authorName(author: Part) {
  const parts = ["first-name", "middle-name", "last-name"].map(key => label(child(author, key)));
  return parts.filter(Boolean).join(" ") || label(child(author, "nickname"));
}

function metadata(root: Part): ParsedBook {
  const description = child(root, "description");
  const info = child(description, "title-info");
  const date = child(info, "date");
  const year = date?.[":@"]?.["@_value"] || label(date) || label(child(child(description, "publish-info"), "year"));
  return {
    title: label(child(info, "book-title")),
    author: children(info).filter(p => tag(p) === "author").map(authorName).filter(Boolean).join(", "),
    year: year.match(/\d{4}/)?.[0] ?? "",
    description: label(child(info, "annotation")),
    tags: children(info).filter(p => tag(p) === "genre").map(label).filter(Boolean),
    sections: [],
    toc: [],
  };
}

const imageTypes = new Map([
  ["image/png", { extension: "png", signature: /^\x89PNG\r\n\x1a\n/ }],
  ["image/jpeg", { extension: "jpg", signature: /^\xff\xd8\xff/ }],
  ["image/gif", { extension: "gif", signature: /^GIF8[79]a/ }],
  ["image/webp", { extension: "webp", signature: /^RIFF[\s\S]{4}WEBP/ }],
]);

// Flibusta archives can recompress JPEG/PNG as WebP while preserving the original MIME label.
const recompressedRasterLabels = new Set(["image/jpeg", "image/jpg", "image/png"]);
function imageType(mime: string, data: Buffer) {
  const declared = imageTypes.get(mime);
  if (!recompressedRasterLabels.has(mime) || data.length < 20 ||
      !imageTypes.get("image/webp")!.signature.test(data.subarray(0, 12).toString("latin1")) ||
      data.readUInt32LE(4) + 8 !== data.length) return declared;
  const size = data.readUInt32LE(16);
  if (size > 0 && size <= data.length - 20 && /^VP8[ LX]$/.test(data.toString("latin1", 12, 16))) {
    return imageTypes.get("image/webp");
  }
  return declared;
}

function decodeImage(part: Part, remaining: number) {
  const mime = part[":@"]?.["@_content-type"] ?? "";
  const encoded = text(part).replace(/\s/g, "");
  const data = Buffer.from(encoded, "base64");
  if (data.length > remaining || data.toString("base64") !== encoded) throw Error("Invalid FB2 binary");
  const type = imageType(mime.toLowerCase(), data);
  if (!type?.signature.test(data.subarray(0, 12).toString("latin1"))) throw Error("Invalid FB2 image");
  return { data, extension: type.extension };
}

function readImages(root: Part, limits: UploadLimits) {
  const paths = new Map<string, string>();
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const part of children(root)) {
    if (tag(part) !== "binary") continue;
    const id = part[":@"]?.["@_id"];
    if (!id || paths.has("#" + id) || files.size >= limits.maxEntries) {
      throw Error("Invalid FB2 resource");
    }
    const { data, extension } = decodeImage(part, limits.maxUncompressedBytes - total);
    total += data.length;
    const path = "image-" + (files.size + 1) + "." + extension;
    paths.set("#" + id, path);
    files.set(path, data);
  }
  return { paths, files };
}

const htmlTags = new Map([
  ["p", "p"], ["v", "p"], ["text-author", "p"], ["date", "p"],
  ["emphasis", "em"], ["strong", "strong"], ["title", "h2"], ["subtitle", "h2"],
]);
const textContainers = new Set([
  "poem", "stanza", "epigraph", "cite", "annotation", "a", "style", "sup", "sub", "strikethrough", "code",
]);

function localImage(node: Part, paths: ReadonlyMap<string, string>) {
  const path = paths.get(node[":@"]?.["@_href"] ?? "");
  return path ? '<img src="' + path + '"/>' : "";
}

function render(node: Part, paths: ReadonlyMap<string, string>): string {
  const name = tag(node);
  if (name === "#text") return escapeHtml(text(node));
  if (name === "empty-line") return "<br/>";
  if (name === "image") return localImage(node, paths);
  const html = htmlTags.get(name);
  if (!html && !textContainers.has(name)) return "";
  const inner = html === "h2" ? escapeHtml(label(node)) : children(node).map(item => render(item, paths)).join("");
  return html ? "<" + html + ">" + inner + "</" + html + ">" : inner;
}

function appendSection(book: ParsedBook, title: string, body: string, files: ReadonlyMap<string, Buffer>) {
  if (!body) return;
  const ordinal = book.sections.length + 1;
  const href = "section-" + ordinal + ".xhtml";
  const clean = cleanSectionHtml(body, files, href);
  if (!clean.plainText) return;
  const heading = title ? "<h2>" + escapeHtml(title) + "</h2>" : "";
  const safeHtml = heading + clean.safeHtml;
  // Inline emphasis must not add spaces before punctuation in the search text.
  const plainText = plainTextFromXhtml(safeHtml.replace(/<\/?(?:em|strong)>/g, ""));
  book.sections.push({
    id: String(ordinal), href, title: title || null, plainText, safeHtml, images: clean.images,
  });
}

function readSection(
  node: Part, depth: number, book: ParsedBook, images: ReturnType<typeof readImages>,
) {
  const titleNode = child(node, "title");
  const title = label(titleNode);
  const first = book.sections.length + 1;
  const tocIndex = book.toc.length;

  let markup = "";
  function flush() {
    appendSection(book, book.sections.length < first ? title : "", markup.trim(), images.files);
    markup = "";
  }

  for (const part of children(node)) {
    if (part === titleNode) continue;
    if (tag(part) === "section") {
      flush();
      const childDepth = tag(node) === "body" && !title ? depth : depth + 1;
      readSection(part, childDepth, book, images);
    } else {
      markup += render(part, images.paths);
    }
  }
  flush();
  if (title && book.sections.length >= first) {
    book.toc.splice(tocIndex, 0, { sectionOrdinal: first, title, depth, anchor: null, offset: 0 });
  }
}

function fictionBook(xml: string): Part | undefined {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw Error("Forbidden FB2 declaration");
  if (!/<(?:[^\s<>:]+:)?FictionBook(?=[\s/>]|$)/.test(xml)) return undefined;
  if (XMLValidator.validate(xml) !== true) throw Error("Malformed XML");
  const [root]: Part[] = ordered.parse(xml);
  if (root && normalize(root, {}) && tag(root) === "FictionBook") return root;
}

export function parseFb2(
  bytes: Uint8Array,
  limits: UploadLimits = uploadLimits,
): ParsedEpub {
  if (!bytes.length || bytes.length > limits.maxCompressedBytes) return { ok: false, error: "read" };
  try {
    const root = fictionBook(decodeFb2(bytes));
    if (!root) return { ok: false, error: "format" };
    const book = metadata(root);
    const images = readImages(root, limits);
    for (const part of children(root)) {
      if (tag(part) === "body") readSection(part, 0, book, images);
    }
    if (!book.title || !book.sections.length) return { ok: false, error: "read" };
    return { ok: true, book };
  } catch {
    return { ok: false, error: "read" };
  }
}
