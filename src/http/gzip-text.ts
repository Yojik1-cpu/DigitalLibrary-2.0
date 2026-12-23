import type { FastifyReply, FastifyRequest } from "fastify";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const encode = promisify(gzip);
const minBytes = 1024;

// Identity is the fallback unless explicitly excluded. An explicit coding wins over "*".
function qualities(header: string) {
  const values = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [coding, ...params] = part.trim().split(";");
    const match = params.length === 1 && /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(params[0]);
    values.set(coding.trim(), params.length === 0 ? 1 : match ? Number(match[1]) : 0);
  }
  return {
    gzip: values.get("gzip") ?? values.get("*") ?? 0,
    identity: values.get("identity") ?? (values.get("*") === 0 ? 0 : undefined),
  };
}

function vary(reply: FastifyReply) {
  const prior = String(reply.getHeader("vary") ?? "");
  if (!prior.split(",").some(s => ["*", "accept-encoding"].includes(s.trim().toLowerCase()))) {
    reply.header("Vary", prior ? prior + ", Accept-Encoding" : "Accept-Encoding");
  }
}

// Opt in only on public JS/CSS and the authorized, secret-free section JSON.
// Do not use for session, search, form HTML, user-reflected data or downloads.
export async function gzipText(request: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (request.method !== "GET" && request.method !== "HEAD") return payload;
  if (reply.statusCode === 304) { vary(reply); return payload; }
  const type = String(reply.getHeader("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (reply.statusCode !== 200 || !["text/css", "text/javascript", "application/javascript", "application/json"].includes(type)
      || (typeof payload !== "string" && !Buffer.isBuffer(payload))
      || request.headers.range !== undefined || reply.hasHeader("content-range")
      || reply.hasHeader("content-encoding") || reply.hasHeader("content-disposition") || reply.hasHeader("set-cookie")
      || /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(String(reply.getHeader("cache-control") ?? ""))
      || (reply.hasHeader("etag") && !String(reply.getHeader("etag")).startsWith("W/"))) return payload;

  vary(reply);
  const q = qualities(String(request.headers["accept-encoding"] ?? ""));
  if (q.gzip === 0 && q.identity === 0) {
    reply.code(406).removeHeader("content-length").removeHeader("content-type").removeHeader("etag");
    return Buffer.alloc(0);
  }
  if (q.gzip === 0 || (q.identity !== undefined && q.identity > q.gzip)) return payload;
  const length = Buffer.byteLength(payload);
  if (length < minBytes && q.identity !== 0) return payload;
  const compressed = await encode(payload, { level: 4 });
  if (compressed.length >= length && q.identity !== 0) return payload;
  reply.header("Content-Encoding", "gzip").header("Content-Length", compressed.length);
  return compressed;
}
