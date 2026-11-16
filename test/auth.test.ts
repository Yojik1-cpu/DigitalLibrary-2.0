import assert from "node:assert/strict";
import test from "node:test";
import { hashPassword, verifyPassword, type Queryable, type UserRow } from "../src/auth.js";
import { buildApp } from "../src/app.js";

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
