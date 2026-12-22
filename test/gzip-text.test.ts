import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { buildApp } from "../src/app.js";
import { createSessionToken, type Queryable } from "../src/auth.js";
import { gzipText } from "../src/http/gzip-text.js";

const content = "Chapter text. ".repeat(600);
const chapter = { id: "2", title: "An example", plainText: content, safeHtml: "<p>" + content + "</p>",
  previousSectionId: null, nextSectionId: "3" };
const database: Queryable = {
  async query<Row>(sql: string) {
    const rows = sql.includes("FROM users WHERE id") ? [{ id: "1", login: "reader", role: "reader" }]
      : sql.includes("s.plain_text") ? [{ ...chapter }] : [];
    return { rows: rows as Row[], rowCount: rows.length };
  },
};

test("actual asset and authorized chapter routes negotiate gzip without storing private data", async t => {
  const app = buildApp({ database, sessionSecret: "compression-test-only" });
  t.after(() => app.close());
  const cookie = "dl_session=" + createSessionToken("1", "compression-test-only");
  const section = "/api/books/1/sections/2";
  for (const url of ["/assets/library.css", "/assets/library.js", section]) {
    const raw = await app.inject({ url, headers: { cookie } });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers["content-encoding"], undefined);
    assert.equal(raw.headers.vary, "Accept-Encoding");
    for (const encoding of ["gzip", "br, GZIP;q=0.8", "*;q=1"]) {
      const headers = { cookie, "accept-encoding": encoding };
      const res = await app.inject({ url, headers });
      assert.equal(res.headers["content-encoding"], "gzip");
      assert.equal(Number(res.headers["content-length"]), res.rawPayload.length);
      assert.deepEqual(gunzipSync(res.rawPayload), raw.rawPayload);
      assert.equal(res.headers["cache-control"], raw.headers["cache-control"]);
      const head = await app.inject({ method: "HEAD", url, headers });
      assert.equal(head.rawPayload.length, 0);
      assert.equal(head.headers["content-length"], res.headers["content-length"]);
      assert.equal(head.headers["content-encoding"], "gzip");
    }
    for (const encoding of ["", "br", "gzip;q=0, *;q=1", "gzip;q=0.1, identity;q=1"]) {
      const res = await app.inject({ url, headers: { cookie, "accept-encoding": encoding } });
      assert.equal(res.headers["content-encoding"], undefined);
      assert.deepEqual(res.rawPayload, raw.rawPayload);
    }
  }
  const headers = { "accept-encoding": "gzip" };
  assert.equal((await app.inject({ url: section, headers: { ...headers, cookie } })).headers["cache-control"], "no-store");
  for (const [url, expected] of [[section,401],[section + "?groupId=3",404],["/login",200]] as const) {
    const res = await app.inject({ url, headers: url === section ? headers : { ...headers, cookie } });
    assert.equal(res.statusCode, expected);
    assert.equal(res.headers["content-encoding"], undefined);
  }
  const never = await app.inject({ url: section, headers: { cookie, "accept-encoding": "gzip;q=0, identity;q=0" } });
  assert.equal(never.statusCode, 406);
  assert.equal(never.headers.vary, "Accept-Encoding");
});

test("opt-in hook preserves existing vary, range, status, streams and no-transform responses", async t => {
  const app = Fastify(); t.after(() => app.close());
  app.get<{ Params: { kind: string } }>("/:kind", { onSend: gzipText }, async (request, reply) => {
    const kind = request.params.kind;
    reply.type("text/css").header("Vary", kind === "star" ? "*" : "Origin");
    if (kind === "tiny") return "abc";
    if (kind === "already") reply.header("Content-Encoding","br");
    if (kind === "range") reply.code(206).header("Content-Range", "bytes 0-5/100");
    if (kind === "notmod") return reply.code(304).send();
    if (kind === "stream") return Readable.from([content]);
    if (kind === "notransform") reply.header("Cache-Control", "public, no-transform");
    if (kind === "download") reply.header("Content-Disposition","attachment");
    if (kind === "cookie") reply.header("Set-Cookie","example=value");
    if (kind === "etag") reply.header("ETag", '"identity-only"');
    if (kind === "bin") reply.type("application/octet-stream");
    return content;
  });
  const headers = { "accept-encoding": "gzip" };
  for (const kind of ["tiny","range","stream","notransform","download","cookie","etag","bin"]) {
    assert.equal((await app.inject({ url:"/" + kind, headers })).headers["content-encoding"], undefined, kind);
  }
  assert.equal((await app.inject({url:"/normal", headers:{...headers, range:"bytes=0-5"}})).headers["content-encoding"], undefined);
  assert.equal((await app.inject({url:"/already", headers})).headers["content-encoding"], "br");
  assert.equal((await app.inject({url:"/normal", headers})).headers.vary, "Origin, Accept-Encoding");
  assert.equal((await app.inject({url:"/star", headers})).headers.vary, "*");
  const notmod = await app.inject({url:"/notmod", headers});
  assert.equal(notmod.statusCode, 304);
  assert.equal(notmod.headers.vary, "Origin, Accept-Encoding");
  assert.equal(notmod.rawPayload.length, 0);
});
