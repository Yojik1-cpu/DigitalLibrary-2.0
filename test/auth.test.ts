import assert from "node:assert/strict";
import test from "node:test";
import { hashPassword, verifyPassword, type Queryable, type UserRow } from "../src/auth.js";
import { buildApp } from "../src/app.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "./database.js";

test("registration creates a reader, signs them in and preserves existing credentials", {
  skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL is not set",
}, async t => {
  const db = await createTestDatabase();
  const app = buildApp({ database: db.pool, sessionSecret: "registration-test" });
  t.after(async () => { await app.close(); await db.close(); });
  await migrate(db.pool);
  const page = await app.inject("/register");
  assert.match(page.body, /action="\/register"/);
  assert.match(page.body, /autocomplete="new-password"/);
  assert.match((await app.inject("/login")).body, /href="\/register"/);
  const register = (login: string, password: string) => app.inject({
    method: "POST", url: "/register", payload: { login, password, role: "librarian" },
  });
  for (const [login, password] of [[" ", "secret"], ["user", " "], ["a".repeat(65), "secret"], ["user", "a".repeat(257)]]) {
    assert.equal((await register(login, password)).statusCode, 400);
  }
  const result = await register(" reader ", "secret");
  assert.equal(result.statusCode, 201);
  const { rows } = await db.pool.query("SELECT * FROM users");
  assert.equal(rows.length, 1);
  assert.equal(await verifyPassword("secret", rows[0].password_hash), true);
  const expected = { user: { id: rows[0].id, login: "reader", role: "reader" } };
  assert.deepEqual(result.json(), expected);
  const cookie = cookieValue(result.headers["set-cookie"]).split(";")[0];
  assert.deepEqual((await app.inject({ url: "/session", headers: { cookie } })).json(), expected);
  const duplicate = await register("reader", "replacement");
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.headers["set-cookie"], undefined);
  const login = await app.inject({ method: "POST", url: "/login", payload: { login: "reader", password: "secret" } });
  assert.equal(login.statusCode, 200);
});

function databaseFor(user: UserRow): Queryable {
  return {
    async query<Row>(sql: string): Promise<{ rows: Row[]; rowCount: number }> {
      if (sql.includes("WHERE login")) {
        return { rows: [user] as Row[], rowCount: 1 };
      }
      if (sql.includes("WHERE id")) {
        return { rows: [{ id: user.id, login: user.login, role: user.role }] as Row[], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function cookieValue(headers: string | string[] | undefined): string {
  if (typeof headers !== "string") {
    throw new Error("Expected a single Set-Cookie header");
  }
  return headers;
}

test("password hashes use a unique salt and verify safely", async () => {
  const first = await hashPassword("correct horse battery staple");
  const second = await hashPassword("correct horse battery staple");

  assert.notEqual(first, second);
  assert.equal(await verifyPassword("correct horse battery staple", first), true);
  assert.equal(await verifyPassword("wrong password", first), false);
});

test("login, session validation, role exposure, and logout use a signed HttpOnly cookie", async () => {
  const passwordHash = await hashPassword("reader-password");
  const app = buildApp({
    database: databaseFor({
      id: "7",
      login: "reader",
      password_hash: passwordHash,
      role: "reader",
    }),
    sessionSecret: "test-secret",
  });

  try {
    const invalid = await app.inject({
      method: "POST",
      url: "/login",
      payload: { login: "reader", password: "wrong" },
    });
    assert.equal(invalid.statusCode, 401);
    assert.deepEqual(invalid.json(), { error: "Invalid credentials" });
    assert.equal(invalid.headers["set-cookie"], undefined);

    const login = await app.inject({
      method: "POST",
      url: "/login",
      payload: { login: "reader", password: "reader-password" },
    });
    assert.equal(login.statusCode, 200);
    const cookie = cookieValue(login.headers["set-cookie"]);
    assert.match(cookie ?? "", /dl_session=/);
    assert.match(cookie ?? "", /HttpOnly/);
    assert.match(cookie ?? "", /SameSite=Lax/);
    assert.doesNotMatch(cookie ?? "", /Secure/);

    const session = await app.inject({
      method: "GET",
      url: "/session",
      headers: { cookie: cookie.split(";")[0] },
    });
    assert.equal(session.statusCode, 200);
    assert.deepEqual(session.json(), {
      user: { id: "7", login: "reader", role: "reader" },
    });

    const forged = await app.inject({
      method: "GET",
      url: "/session",
      headers: { cookie: "dl_session=not-a-valid-signature" },
    });
    assert.equal(forged.statusCode, 401);

    const logout = await app.inject({
      method: "POST",
      url: "/logout",
      headers: { cookie: cookie.split(";")[0] },
    });
    assert.equal(logout.statusCode, 204);
    assert.match(cookieValue(logout.headers["set-cookie"]), /Max-Age=0/);

    const secureLogin = await app.inject({
      method: "POST",
      url: "/login",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-proto": "https",
      },
      payload: "login=reader&password=reader-password",
    });
    assert.match(cookieValue(secureLogin.headers["set-cookie"]), /Secure/);
  } finally {
    await app.close();
  }
});
