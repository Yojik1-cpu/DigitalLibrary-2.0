import { XMLParser } from "fast-xml-parser";
import yauzl from "yauzl";
import { uploadLimits, type UploadLimits } from "./limits.js";

export type EpubSpineItem = {
  id: string;
  href: string;
};

export type InspectedEpub =
  | { ok: true; opfPath: string; spine: EpubSpineItem[] }
  | { ok: false; error: "format" | "read" };

export type LoadedEpub =
  | {
      ok: true;
      opfPath: string;
      spine: EpubSpineItem[];
      navPath: string | null;
      ncxPath: string | null;
      files: ReadonlyMap<string, Buffer>;
    }
  | { ok: false; error: "format" | "read" };

type XmlNode = Record<string, unknown>;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
});

function extensionOf(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot).toLowerCase();
}

function isSafeZipPath(name: string): boolean {
  if (
    !name ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    return false;
  }
  const parts = name.split("/");
  return parts.every(
    (part, index) =>
      part !== ".." && (part !== "" || index === parts.length - 1),
  );
}

function asNodes(value: unknown): XmlNode[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  return Array.isArray(value) ? value.filter(isNode) : [value as XmlNode];
}

function isNode(value: unknown): value is XmlNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function attr(node: XmlNode, name: string): string {
  const value = node[`@_${name}`];
  return typeof value === "string" ? value : "";
}

function hasXmlExpansion(xml: string): boolean {
  return /<!DOCTYPE|<!ENTITY/i.test(xml);
}

function decodePathSegments(href: string): string[] | null {
  try {
    const segments = href.split("/").map((part) => decodeURIComponent(part));
    return segments.some((part) => /[/\\\0]/.test(part))
      ? null
      : segments.filter((part) => part !== "" && part !== ".");
  } catch {
    return null;
  }
}

export function resolveArchivePath(baseFile: string, href: string): string | null {
  if (!href || /^(\/|[a-z][a-z0-9+.-]*:)/i.test(href)) return null;
  const parts = decodePathSegments(href);
  if (!parts) return null;
  const segments = baseFile.split("/").slice(0, -1);
  for (const part of parts) {
    if (part === "..") {
      if (segments.pop() === undefined) return null;
    } else {
      segments.push(part);
    }
  }
  return segments.join("/") || null;
}

function readZip(
  bytes: Buffer,
  limits: UploadLimits,
): Promise<Map<string, Buffer> | "read"> {
  return new Promise((resolve) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        resolve("read");
        return;
      }

      const entries = new Map<string, Buffer>();
      const seenNames = new Set<string>();
      let totalUncompressed = 0;
      let count = 0;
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
        count += 1;
        const name = entry.fileName;
        const uncompressed = entry.uncompressedSize;
        const compressed = entry.compressedSize;
        totalUncompressed += uncompressed;
        if (
          count > limits.maxEntries ||
          !isSafeZipPath(name) ||
          seenNames.has(name) ||
          totalUncompressed > limits.maxUncompressedBytes ||
          (compressed > 0 &&
            uncompressed > limits.ratioMinBytes &&
            uncompressed / compressed > limits.maxCompressionRatio)
        ) {
          finish("read");
          return;
        }
        seenNames.add(name);
        if (name.endsWith("/")) {
          zip.readEntry();
          return;
        }

        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            finish("read");
            return;
          }
          const chunks: Buffer[] = [];
          let received = 0;
          stream.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (
              received > entry.uncompressedSize ||
              received > limits.maxUncompressedBytes
            ) {
              stream.destroy();
              finish("read");
              return;
            }
            chunks.push(chunk);
          });
          stream.on("end", () => {
            if (settled) {
              return;
            }
            entries.set(name, Buffer.concat(chunks));
            zip.readEntry();
          });
          stream.on("error", () => finish("read"));
        });
      });
      zip.readEntry();
    });
  });
}

export function checkedXmlSource(bytes: Buffer, limits: UploadLimits): string | null {
  if (bytes.length > limits.maxXmlBytes) return null;
  const xml = bytes.toString("utf8");
  return hasXmlExpansion(xml) ? null : xml;
}

function parseXml(bytes: Buffer, limits: UploadLimits): XmlNode | "read" {
  const xml = checkedXmlSource(bytes, limits);
  if (xml === null) {
    return "read";
  }
  try {
    const parsed = xmlParser.parse(xml) as unknown;
    return isNode(parsed) ? parsed : "read";
  } catch {
    return "read";
  }
}

function packagePath(
  containerXml: Buffer,
  limits: UploadLimits,
): string | "format" | "read" {
  const parsed = parseXml(containerXml, limits);
  if (parsed === "read") {
    return "read";
  }
  const container = parsed.container;
  if (!isNode(container)) {
    return "format";
  }
  const rootfiles = isNode(container.rootfiles) ? container.rootfiles : undefined;
  const rootfile = asNodes(rootfiles?.rootfile).find(
    (file) => attr(file, "media-type") === "application/oebps-package+xml",
  );
  const fullPath = rootfile ? attr(rootfile, "full-path") : "";
  if (!fullPath || !isSafeZipPath(fullPath)) {
    return fullPath.includes("..") ? "read" : "format";
  }
  return fullPath;
}

function spineFromPackage(
  opfPath: string,
  opfBytes: Buffer,
  entries: ReadonlyMap<string, Buffer>,
  limits: UploadLimits,
): { spine: EpubSpineItem[]; navPath: string | null; ncxPath: string | null } | "read" {
  const parsed = parseXml(opfBytes, limits);
  if (parsed === "read") {
    return "read";
  }
  const packageNode = parsed.package;
  if (
    !isNode(packageNode) ||
    !isNode(packageNode.manifest) ||
    !isNode(packageNode.spine)
  ) {
    return "read";
  }
  const manifest = new Map<string, string>();
  let navPath: string | null = null;
  for (const item of asNodes(packageNode.manifest.item)) {
    const id = attr(item, "id");
    const href = attr(item, "href").split(/[?#]/, 1)[0];
    const resolved = resolveArchivePath(opfPath, href);
    if (!id || !resolved || !entries.has(resolved)) {
      return "read";
    }
    manifest.set(id, resolved);
    if (navPath === null && attr(item, "properties").split(/\s+/).includes("nav")) {
      navPath = resolved;
    }
  }
  const spine = asNodes(packageNode.spine.itemref).map((item) => {
    const id = attr(item, "idref");
    const href = manifest.get(id);
    return href ? { id, href } : undefined;
  });
  if (spine.length === 0 || spine.some((item) => !item)) {
    return "read";
  }
  return {
    spine: spine.filter((item): item is EpubSpineItem => item !== undefined),
    navPath,
    ncxPath: manifest.get(attr(packageNode.spine, "toc")) ?? null,
  };
}

export async function loadEpub(
  filename: string,
  bytes: Uint8Array,
  limits: UploadLimits = uploadLimits,
): Promise<LoadedEpub> {
  if (extensionOf(filename) !== ".epub") {
    return { ok: false, error: "format" };
  }
  if (bytes.byteLength > limits.maxCompressedBytes) {
    return { ok: false, error: "read" };
  }

  const entries = await readZip(Buffer.from(bytes), limits);
  if (entries === "read") {
    return { ok: false, error: "read" };
  }

  const mimetype = entries.get("mimetype")?.toString("utf8").trim();
  if (mimetype !== "application/epub+zip") {
    return { ok: false, error: "format" };
  }
  const container = entries.get("META-INF/container.xml");
  if (!container) {
    return { ok: false, error: "format" };
  }
  const opfPath = packagePath(container, limits);
  if (opfPath === "format" || opfPath === "read") {
    return { ok: false, error: opfPath };
  }
  const opf = entries.get(opfPath);
  if (!opf) {
    return { ok: false, error: "read" };
  }
  const contents = spineFromPackage(opfPath, opf, entries, limits);
  if (contents === "read") {
    return { ok: false, error: "read" };
  }
  return { ok: true, opfPath, ...contents, files: entries };
}

export async function inspectEpub(
  filename: string,
  bytes: Uint8Array,
  limits: UploadLimits = uploadLimits,
): Promise<InspectedEpub> {
  const loaded = await loadEpub(filename, bytes, limits);
  return loaded.ok
    ? { ok: true, opfPath: loaded.opfPath, spine: loaded.spine }
    : loaded;
}
