import assert from "node:assert/strict";
import test from "node:test";

import { createSessionToken } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const sessionSecret = "book-card-test-secret";

test(
  "book card shows filled details and contents without changing popularity",
  {
    skip: !databaseUrl ? "TEST_DATABASE_URL is not set" : false,
  },
  async () => {
    const database = await createTestDatabase();
    const app = buildApp({ database: database.pool, sessionSecret });

    try {
      await migrate(database.pool);
      const guest = await app.inject({ method: "GET", url: "/books/1" });
      assert.equal(guest.statusCode, 302);
      assert.equal(guest.headers.location, "/login");
      const forged = await app.inject({
        method: "GET",
        url: "/books/1",
        headers: { cookie: "dl_session=not-a-valid-signature" },
      });
      assert.equal(forged.statusCode, 302);
      assert.equal(forged.headers.location, "/login");

      const user = await database.pool.query<{ id: string }>(
        `INSERT INTO users (login, password_hash, role)
         VALUES ('reader', 'unused', 'reader')
         RETURNING id`,
      );
      const cookie = `dl_session=${createSessionToken(user.rows[0].id, sessionSecret)}`;

      const kolobok = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title, author, description, open_count)
         VALUES ('Kolobok <tale>', NULL, 'A & bun', 3)
         RETURNING id`,
      );
      const kolobokId = kolobok.rows[0].id;
      const card = await app.inject({
        method: "GET",
        url: `/books/${kolobokId}`,
        headers: { cookie },
      });
      assert.equal(card.statusCode, 200);
      assert.match(card.body, /Kolobok &lt;tale&gt;/);
      assert.doesNotMatch(card.body, /<tale>/);
      assert.match(card.body, /A &amp; bun/);
      assert.doesNotMatch(card.body, /A & bun/);
      assert.doesNotMatch(card.body, /class="author"/);
      assert.doesNotMatch(card.body, /class="year"/);
      assert.doesNotMatch(card.body, /class="tags"/);
      assert.doesNotMatch(card.body, /Содержание/);
      assert.match(card.body, /href="\/assets\/library\.css"/);
      assert.match(card.body, /class="site-navigation"/);
      assert.match(card.body, /href="\/">Вернуться в каталог/);
      assert.ok(card.body.includes(`href="/reader/${kolobokId}">Читать с начала`));

      const detail = await app.inject({ url: `/books/${kolobokId}?view=dialog`, headers: { cookie } });
      assert.equal(detail.statusCode, 200);
      assert.match(detail.body, /data-book-detail/);
      assert.match(detail.body, /Kolobok &lt;tale&gt;/);
      assert.match(detail.body, /A &amp; bun/);
      assert.match(detail.body, /data-group-picker-book=/);
      assert.equal(detail.body.match(/id="group-picker-dialog"/g)?.length, 1);
      assert.doesNotMatch(detail.body, /<html|<script|<tale>|Перейти к фрагменту/i);

      const guide = await database.pool.query<{ id: string }>(
        `INSERT INTO books (title, author, year, description, tags, open_count)
         VALUES ('Guide', 'People', 2020, 'About', ARRAY['folk'], 8)
         RETURNING id`,
      );
      const guideId = guide.rows[0].id;
      const sections = await database.pool.query<{ id: string }>(
        `INSERT INTO sections (book_id, ordinal, plain_text, safe_html)
         VALUES
           ($1, 1, 'First part.', '<p>First.</p>'),
           ($1, 2, 'Second part.', '<p>Second.</p>')
         RETURNING id`,
        [guideId],
      );
      await database.pool.query(
        `INSERT INTO toc (book_id, section_id, ordinal, title, anchor, text_offset, depth)
         VALUES
           ($1, $2, 1, 'Start', 'start', 0, 0),
           ($1, $3, 2, 'End', 'end', 7, 1)`,
        [guideId, sections.rows[0].id, sections.rows[1].id],
      );

      const guideCard = await app.inject({
        method: "GET",
        url: `/books/${guideId}`,
        headers: { cookie },
      });
      assert.equal(guideCard.statusCode, 200);
      const guideDialog = await app.inject({ url: `/books/${guideId}?view=dialog`, headers: { cookie } });
      assert.match(guideDialog.body, /Содержание/);
      assert.match(guideDialog.body, /offset=7/);
      assert.match(guideCard.body, /class="author">People</);
      assert.match(guideCard.body, /class="year">2020</);
      assert.match(guideCard.body, /folk/);
      assert.match(guideCard.body, /Содержание/);
      assert.ok(guideCard.body.indexOf(">Start</a>") < guideCard.body.indexOf(">End</a>"));
      assert.match(
        guideCard.body,
        new RegExp(`data-section-id="${sections.rows[0].id}"`),
      );
      assert.match(
        guideCard.body,
        new RegExp(`data-section-id="${sections.rows[1].id}"`),
      );
      assert.ok(guideCard.body.includes(`/reader/${guideId}?sectionId=${sections.rows[0].id}&amp;offset=0`));
      assert.ok(guideCard.body.includes(`/reader/${guideId}?sectionId=${sections.rows[1].id}&amp;offset=7`));
      assert.match(guideCard.body, /data-depth="1"/);

      await app.inject({
        method: "GET",
        url: `/books/${kolobokId}`,
        headers: { cookie },
      });
      await app.inject({
        method: "GET",
        url: `/books/${guideId}`,
        headers: { cookie },
      });
      const missing = await app.inject({
        method: "GET",
        url: "/books/999999",
        headers: { cookie },
      });
      const invalid = await app.inject({
        method: "GET",
        url: "/books/nope",
        headers: { cookie },
      });
      assert.equal(missing.statusCode, 404);
      assert.equal(invalid.statusCode, 404);

      const counts = await database.pool.query(
        "SELECT id, open_count FROM books ORDER BY id",
      );
      assert.deepEqual(counts.rows, [
        { id: kolobokId, open_count: "3" },
        { id: guideId, open_count: "8" },
      ]);
    } finally {
      await app.close();
      await database.close();
    }
  },
);
