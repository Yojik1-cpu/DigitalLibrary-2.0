import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { buildApp } from "../src/app.js";
import { createSessionToken, type Queryable } from "../src/auth.js";
import { registerReaderShellRoutes } from "../src/routes/reader-shell.js";

const sessionSecret = "reader-build-test-secret";
const headers = { cookie: `dl_session=${createSessionToken("1", sessionSecret)}` };
const database: Queryable = {
  async query<Row>(sql: string, values?: readonly unknown[]) {
    let rows: unknown[];
    if (sql.includes("FROM users WHERE id")) {
      rows = [{ id: "1", login: "reader", role: "reader" }];
    } else if (sql.includes("FROM books WHERE id")) {
      rows = values?.[0] === "7" ? [{ id: "7", title: 'Книга <A> & "Б"' }] : [];
    } else {
      throw new Error("Unexpected reader shell query: " + sql);
    }
    return { rows: rows as Row[], rowCount: rows.length };
  },
};

test("direct reader link serves the entry from the real Vite build", async (t) => {
  const app = buildApp({ database, sessionSecret });
  t.after(() => app.close());

  const shell = await app.inject({ url: "/reader/7?sectionId=10&offset=2", headers });
  assert.equal(shell.statusCode, 200, shell.body);
  assert.match(shell.headers["content-type"] ?? "", /^text\/html/);
  assert.match(shell.body, /data-book-id="7"/);
  assert.match(shell.body, /data-book-title="Книга &lt;A&gt; &amp; &quot;Б&quot;"/);
  assert.match(shell.body, /class="site-header reader-header"/);
  assert.match(shell.body, /href="\/my-bookmarks">Мои закладки/);
  assert.match(shell.body, /action="\/logout" data-logout-form/);
  assert.match(shell.body, /href="\/assets\/library\.css"/);
  assert.match(shell.body, /src="\/assets\/library\.js"/);

  assert.match(shell.body, /id="reader-search-actions"/);
  assert.match(shell.body, /id="reader-font"/);
  assert.match(shell.body, /id="reader-bookmark-actions"/);
  assert.match(shell.body, /action="\/" method="get"[^>]*>[\s\S]*?Каталог[\s\S]*?name="q"/);

  const build = path.resolve("dist/reader");
  const manifest = JSON.parse(await readFile(path.join(build, ".vite/manifest.json"), "utf8"));
  const entry = manifest["index.html"];
  assert.equal(entry.isEntry, true);
  assert.match(entry.file, /^assets\/[\w.-]+-[\w-]+\.js$/);
  const css = "/reader-assets/" + entry.css[0];
  assert.ok(shell.body.includes(`href="${css}"`));
  const style = await app.inject({ url: css });
  assert.equal(style.statusCode, 200);
  assert.match(style.body, /fragment-panel/);
  const url = "/reader-assets/" + entry.file;
  assert.ok(shell.body.includes(`src="${url}"`));
  const js = await app.inject({ url });
  assert.equal(js.statusCode, 200);
  assert.match(js.headers["content-type"] ?? "", /javascript/);
  assert.deepEqual(js.rawPayload, await readFile(path.join(build, entry.file)));
  assert.equal((await app.inject({ url: "/reader-assets/assets/absent.js" })).statusCode, 404);
});

test("reader shell requires a session and an existing book", async (t) => {
  const app = buildApp({ database, sessionSecret });
  t.after(() => app.close());
  const guest = await app.inject({ url: "/reader/7" });
  assert.equal(guest.statusCode, 302);
  assert.equal(guest.headers.location, "/login");
  for (const id of ["unknown", "9223372036854775808", "8"]) {
    assert.equal((await app.inject({ url: "/reader/" + id, headers })).statusCode, 404);
  }
});

test("missing reader build reports the command needed to produce it", async (t) => {
  const emptyBuild = await mkdtemp(path.join(tmpdir(), "reader-build-test-"));
  t.after(() => rmdir(emptyBuild));
  const app = Fastify();
  registerReaderShellRoutes(app, { database, sessionSecret }, emptyBuild);
  t.after(() => app.close());
  for (const url of ["/reader/7", "/reader-assets/assets/entry.js"]) {
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 503);
    assert.match(response.json().error, /npm --prefix web\/reader run build/);
  }
});
