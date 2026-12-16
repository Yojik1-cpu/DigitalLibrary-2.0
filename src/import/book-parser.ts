import { parseEpub, type ParsedEpub } from "./epub-parser.js";
import { parseFb2 } from "./fb2-parser.js";
import { uploadLimits, type UploadLimits } from "./limits.js";

export async function parseBook(
  _filename: string,
  bytes: Uint8Array,
  limits: UploadLimits = uploadLimits,
): Promise<ParsedEpub> {
  if (!bytes.length || bytes.length > limits.maxCompressedBytes) return { ok: false, error: "read" };
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
  return zip ? parseEpub("upload.epub", bytes, limits) : parseFb2(bytes, limits);
}
