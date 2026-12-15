import { createRequire } from "node:module";
import { resolveArchivePath } from "./epub-container.js";
import { plainTextFromXhtml } from "./epub-text.js";

const require = createRequire(import.meta.url);
type HtmlAttributes = Record<string, string>;
const sanitizeHtml = require("sanitize-html") as (
  html: string,
  options: {
    allowedTags: string[];
    allowedAttributes: Record<string, string[]>;
    allowedSchemes: string[];
    allowProtocolRelative: boolean;
    disallowedTagsMode: "discard";
    nonTextTags: string[];
    transformTags: Record<string, (tagName: string, attribs: HtmlAttributes) => {
      tagName: string;
      attribs: HtmlAttributes;
    }>;
  },
) => string;

const allowedTags = [
  "p",
  "br",
  "h1",
  "h2",
  "h3",
  "em",
  "strong",
  "a",
  "img",
  "ul",
  "ol",
  "li",
  "blockquote",
  "span",
];
const nonTextTags = ["script", "style", "textarea", "option", "xmp", "svg", "math", "iframe", "object"];
const anchorAttribute = "data-epub-anchor";

export type LocalImage = {
  sourcePath: string;
  mediaType: string;
  content: Buffer;
};

export type CleanSection = {
  safeHtml: string;
  plainText: string;
  images: LocalImage[];
  anchors: ReadonlyMap<string, number>;
};

function mediaTypeFor(path: string): string | null {
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  return null;
}

function internalImagePath(sourcePath: string): string {
  return `images/${sourcePath.split("/").map((part) => encodeURIComponent(part)).join("/")}`;
}

function localImage(
  src: string,
  files: ReadonlyMap<string, Buffer>,
  baseFile: string,
): LocalImage | null {
  const path = src.split(/[?#]/, 1)[0];
  const sourcePath = resolveArchivePath(baseFile, path);
  if (!sourcePath) return null;
  const mediaType = mediaTypeFor(sourcePath);
  const content = files.get(sourcePath);
  return mediaType && content ? { sourcePath, mediaType, content } : null;
}

function sectionText(html: string, anchorIds: readonly string[]) {
  const anchors = new Map<string, number>();
  const pending: string[] = [];
  const text: string[] = [];
  let length = 0;

  function recordAnchors(offset: number) {
    for (const id of pending) {
      if (!anchors.has(id)) anchors.set(id, offset);
    }
    pending.length = 0;
  }

  const safeHtml = html.replace(/<[^>]+>|[^<]+/g, (fragment) => {
    if (fragment.startsWith("<")) {
      return fragment.replace(/ data-epub-anchor="(\d+)"/g, (_, marker: string) => {
        pending.push(anchorIds[Number(marker)]);
        return "";
      });
    }
    const visible = plainTextFromXhtml(fragment);
    if (visible.length > 0) {
      const offset = text.length > 0 ? length + 1 : 0;
      recordAnchors(offset);
      text.push(visible);
      length = offset + visible.length;
    }
    return fragment;
  });
  recordAnchors(length);
  return { safeHtml, plainText: text.join(" "), anchors };
}

export function cleanSectionHtml(
  xhtml: string,
  files: ReadonlyMap<string, Buffer>,
  baseFile: string,
): CleanSection {
  const anchorIds: string[] = [];
  const images: LocalImage[] = [];
  const markedHtml = sanitizeHtml(xhtml, {
    allowedTags,
    allowedAttributes: {
      "*": [anchorAttribute],
      a: ["href"],
      img: ["src", "alt"],
    },
    allowedSchemes: ["http", "https"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags,
    transformTags: {
      "*": (tagName, attribs) => {
        delete attribs[anchorAttribute];
        const id = attribs.id || attribs["xml:id"] || (tagName === "a" && attribs.name);
        if (tagName === "img") {
          const image = localImage(attribs.src ?? "", files, baseFile);
          if (!image) return { tagName: "missing-image", attribs: {} };
          images.push(image);
          attribs = { src: internalImagePath(image.sourcePath), alt: "" };
        }
        if (id && !nonTextTags.includes(tagName)) {
          attribs[anchorAttribute] = String(anchorIds.push(id) - 1);
          if (!allowedTags.includes(tagName)) tagName = "span";
        }
        return { tagName, attribs };
      },
    },
  });
  return { ...sectionText(markedHtml, anchorIds), images };
}
