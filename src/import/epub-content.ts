import { createRequire } from "node:module";
import { plainTextFromXhtml } from "./epub-text.js";

const require = createRequire(import.meta.url);
const sanitizeHtml = require("sanitize-html") as (
  html: string,
  options: {
    allowedTags: string[];
    allowedAttributes: Record<string, string[]>;
    allowedSchemes: string[];
    allowProtocolRelative: boolean;
    disallowedTagsMode: "discard";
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

export type LocalImage = {
  sourcePath: string;
  mediaType: string;
  content: Buffer;
};

export type CleanSection = {
  safeHtml: string;
  plainText: string;
  images: LocalImage[];
};

function mediaTypeFor(path: string): string | null {
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  return null;
}

function resolveLocalPath(baseFile: string, href: string): string | null {
  const bare = href.split("#")[0]?.split("?")[0] ?? "";
  if (
    !bare ||
    bare.startsWith("//") ||
    bare.startsWith("/") ||
    bare.includes("\\") ||
    /^[a-z][a-z0-9+.-]*:/i.test(bare)
  ) {
    return null;
  }
  const stack = baseFile
    .split("/")
    .slice(0, -1)
    .filter((part) => part.length > 0);
  for (const part of bare.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join("/");
}

function internalImagePath(sourcePath: string): string {
  return `images/${sourcePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/")}`;
}

function rewriteImages(
  xhtml: string,
  files: ReadonlyMap<string, Buffer>,
  baseFile: string,
): { html: string; images: LocalImage[] } {
  const images: LocalImage[] = [];
  const html = xhtml.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "";
    const sourcePath = resolveLocalPath(baseFile, src);
    const mediaType = sourcePath ? mediaTypeFor(sourcePath) : null;
    const content = sourcePath ? files.get(sourcePath) : undefined;
    if (!sourcePath || !mediaType || !content) {
      return "";
    }
    images.push({ sourcePath, mediaType, content });
    return `<img src="${internalImagePath(sourcePath)}" alt="">`;
  });
  return { html, images };
}

export function cleanSectionHtml(
  xhtml: string,
  files: ReadonlyMap<string, Buffer>,
  baseFile: string,
): CleanSection {
  const rewritten = rewriteImages(xhtml, files, baseFile);
  const safeHtml = sanitizeHtml(rewritten.html, {
    allowedTags,
    allowedAttributes: {
      a: ["href"],
      img: ["src", "alt"],
    },
    allowedSchemes: ["http", "https"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
  });
  return {
    safeHtml,
    plainText: plainTextFromXhtml(safeHtml),
    images: rewritten.images,
  };
}
