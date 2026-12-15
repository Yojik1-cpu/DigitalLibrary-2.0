import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../db/migrate.js";
import { buildApp } from "../src/app.js";
import { createSessionToken } from "../src/auth.js";
import { insertBook } from "../src/books/store.js";
import { createTestDatabase } from "./database.js";
import { twoSectionBook } from "./fixtures/books.js";

test("reader content returns one section, its neighbours and local images without changing reading state", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async () => {
  const database = await createTestDatabase();
  const sessionSecret = "reader-content-test";
  const app = buildApp({ database: database.pool, sessionSecret });
  try {
    await migrate(database.pool);
    const { rows: [reader] } = await database.pool.query<{ id: string }>(
      "INSERT INTO users (login, password_hash, role) VALUES ('reader', 'unused', 'reader') RETURNING id",
    );
    const imagePath = "images/рисунок 1.png";
    const imageUrl = "images/" + encodeURIComponent("рисунок 1.png");
    const contents = {
      ...twoSectionBook,
      sections: [
        { ...twoSectionBook.sections[0], safeHtml: `<p>First.</p><img src="images/${imageUrl}">` },
        twoSectionBook.sections[1],
      ],
      images: [{ ...twoSectionBook.images[0], sourcePath: imagePath }],
    };
    const book = await insertBook(database.pool, contents);
    const other = await insertBook(database.pool, twoSectionBook);
    const [first, second] = book.sections;
    const headers = { cookie: `dl_session=${createSessionToken(reader.id, sessionSecret)}` };
    const url = `/api/books/${book.id}`;
    const metadata = await app.inject({ url: `${url}/content`, headers });
    assert.equal(metadata.statusCode, 200);
    assert.deepEqual(metadata.json(), { firstSectionId: first.id, role: "reader", readerId: reader.id, searchAvailability: "unavailable" });
    assert.equal(metadata.headers["cache-control"], "no-store");
    const response = await app.inject({ url: `${url}/sections/${first.id}`, headers });
    assert.equal(response.statusCode, 200);
    const section = response.json();
    assert.equal(section.id, first.id);
    assert.equal(section.plainText, contents.sections[0].plainText);
    assert.equal(section.previousSectionId, null);
    assert.equal(section.nextSectionId, second.id);
    assert.doesNotMatch(response.body, /that was that/i);
    assert.ok(section.safeHtml.includes(`src="${url}/images/${imageUrl}"`));
    const image = await app.inject({ url: `${url}/images/${imageUrl}`, headers });
    assert.equal(image.statusCode, 200);
    const { rows: [group] } = await database.pool.query(
      "INSERT INTO groups(owner_id,name) VALUES ($1,'Читаю') RETURNING id", [reader.id],
    );
    await database.pool.query("INSERT INTO group_books(group_id, book_id) VALUES ($1,$2)", [group.id, book.id]);
    const grouped = `${url}/images/${imageUrl}?groupId=${group.id}`;
    assert.equal((await app.inject({ url: grouped, headers })).statusCode, 200);
    const { rows: [otherReader] } = await database.pool.query(
      "INSERT INTO users(login,password_hash,role) VALUES ('other','unused','reader') RETURNING id",
    );
    const otherHeaders = { cookie: `dl_session=${createSessionToken(otherReader.id, sessionSecret)}` };
    assert.equal((await app.inject({ url: grouped, headers: otherHeaders })).statusCode, 404);
    assert.deepEqual(image.rawPayload, contents.images[0].content);
    assert.equal(image.headers["content-type"], "image/png");

    assert.equal((await app.inject({ url: `${url}/sections/${other.sections[0].id}`, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `${url}/sections/${first.id}?groupId=999`, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `${url}/sections/${first.id}` })).statusCode, 401);
    const next = await app.inject({ url: `${url}/sections/${second.id}`, headers: { ...headers, purpose: "prefetch" } });
    assert.equal(next.statusCode, 200);
    assert.equal(next.json().previousSectionId, first.id);
    assert.deepEqual((await database.pool.query("SELECT open_count FROM books ORDER BY id")).rows, [
      { open_count: "0" }, { open_count: "0" },
    ]);
    assert.equal((await database.pool.query("SELECT 1 FROM reading_places")).rowCount, 0);
    await database.pool.query("DELETE FROM books WHERE id = $1", [book.id]);
    assert.equal((await app.inject({ url: `${url}/content`, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `${url}/sections/${first.id}`, headers })).statusCode, 404);
  } finally {
    await app.close();
    await database.close();
  }
});
