import assert from "node:assert/strict";
import test from "node:test";
import {
  deny,
  isHttpError,
  requireOwner,
  requireRole,
  requireUser,
  type HttpError,
} from "../src/http/access.js";
import {
  csrfTokenForSession,
  isSafeMethod,
  rejectCookieMutation,
} from "../src/http/forms.js";
import { escapeHtml, renderTemplate } from "../src/views.js";
import { createSessionToken, type Queryable, type User } from "../src/auth.js";

const SECRET = "test-secret";
const librarian: User = { id: "7", login: "librarian", role: "librarian" };
const reader: User = { id: "8", login: "reader", role: "reader" };

type AccessRequest = {
  method: string;
  headers: {
    cookie?: string;
    "x-csrf-token"?: string;
  };
  body?: unknown;
};

function databaseFor(users: readonly User[]): Queryable {
  return {
    async query<Row>(sql: string, values?: readonly unknown[]) {
      if (!sql.includes("WHERE id")) {
        return { rows: [] as Row[], rowCount: 0 };
      }
      const user = users.find((item) => item.id === String(values?.[0]));
      return {
        rows: (user ? [user] : []) as Row[],
        rowCount: user ? 1 : 0,
      };
    },
  };
}

function cookieFor(user: User): string {
  return `dl_session=${createSessionToken(user.id, SECRET)}`;
}

function requestFor(
  user: User | null,
  method = "GET",
  body?: unknown,
): AccessRequest {
  return {
    method,
    headers: {
      ...(user ? { cookie: cookieFor(user) } : {}),
    },
    body,
  };
}

function responseFor(error: HttpError) {
  const reply = {
    statusCode: 0,
    payload: undefined as unknown,
    code(status: number) {
      this.statusCode = status;
      return this;
    },
    send(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
  deny(reply as never, error);
  return { statusCode: reply.statusCode, payload: reply.payload };
}

test("template values are escaped and missing placeholders stay empty", () => {
  assert.equal(
    escapeHtml(`<img alt="a&b" data-name='x'>`),
    "&lt;img alt=&quot;a&amp;b&quot; data-name=&#39;x&#39;&gt;",
  );
  assert.equal(
    renderTemplate("<h1>{{ title }}</h1><p>{{ note }}</p>", {
      title: "<script>",
    }),
    "<h1>&lt;script&gt;</h1><p></p>",
  );
});

test("anonymous requests, the wrong role, a foreign resource, and a missing resource use the shared status codes", async () => {
  const database = databaseFor([librarian, reader]);
  const anonymous = await requireUser(requestFor(null, "POST"), {
    database,
    sessionSecret: SECRET,
  });
  assert.deepEqual(anonymous, { status: 401, error: "Authentication required" });
  if (isHttpError(anonymous)) {
    assert.deepEqual(responseFor(anonymous), {
      statusCode: 401,
      payload: { error: "Authentication required" },
    });
  }

  const readerAccess = await requireUser(requestFor(reader), {
    database,
    sessionSecret: SECRET,
  });
  if (isHttpError(readerAccess)) {
    throw new Error("expected a reader session");
  }
  assert.deepEqual(requireRole(readerAccess.user, "librarian"), {
    status: 403,
    error: "Forbidden",
  });

  const librarianAccess = await requireUser(requestFor(librarian), {
    database,
    sessionSecret: SECRET,
  });
  if (isHttpError(librarianAccess)) {
    throw new Error("expected a librarian session");
  }
  const allowed = requireRole(librarianAccess.user, "librarian");
  if (isHttpError(allowed)) {
    throw new Error("expected the librarian role to pass");
  }
  assert.deepEqual(requireOwner(allowed, "9"), { status: 403, error: "Forbidden" });
  assert.deepEqual(requireOwner(allowed, null), { status: 404, error: "Not found" });
  assert.equal(requireOwner(allowed, librarian.id), allowed);
});

test("cookie mutations require a session-bound CSRF token and GET skips that check", async () => {
  const database = databaseFor([librarian]);
  const post = requestFor(librarian, "POST");
  const access = await requireUser(post, { database, sessionSecret: SECRET });
  if (isHttpError(access)) {
    throw new Error("expected a librarian session");
  }

  assert.deepEqual(rejectCookieMutation(post, access.sessionToken, SECRET), {
    status: 400,
    error: "Invalid CSRF token",
  });

  const token = csrfTokenForSession(access.sessionToken, SECRET);
  const wrong = { ...post, headers: { ...post.headers, "x-csrf-token": "not-the-token" } };
  assert.equal(rejectCookieMutation(wrong, access.sessionToken, SECRET)?.status, 400);

  const formPost = { ...post, body: { _csrf: token } };
  assert.equal(rejectCookieMutation(formPost, access.sessionToken, SECRET), null);

  const headerPost = {
    ...post,
    headers: { ...post.headers, "x-csrf-token": token },
  };
  assert.equal(rejectCookieMutation(headerPost, access.sessionToken, SECRET), null);

  const read = requestFor(librarian, "GET");
  assert.equal(isSafeMethod("GET"), true);
  assert.equal(isSafeMethod("POST"), false);
  assert.equal(rejectCookieMutation(read, access.sessionToken, SECRET), null);
  assert.equal(
    rejectCookieMutation(
      { ...read, headers: { ...read.headers, "x-csrf-token": "not-the-token" } },
      access.sessionToken,
      SECRET,
    ),
    null,
  );
});

test("a forged cookie, an empty session, and a deleted account stay anonymous", async () => {
  const database = databaseFor([librarian]);
  const forgedRequest = {
    method: "POST",
    headers: { cookie: "dl_session=not-a-valid-signature" },
    body: undefined,
  };
  const forged = await requireUser(forgedRequest, {
    database,
    sessionSecret: SECRET,
  });
  assert.deepEqual(forged, { status: 401, error: "Authentication required" });

  const emptyRequest = {
    method: "GET",
    headers: { cookie: "theme=dark; dl_session=" },
    body: undefined,
  };
  const empty = await requireUser(emptyRequest, {
    database,
    sessionSecret: SECRET,
  });
  assert.deepEqual(empty, { status: 401, error: "Authentication required" });

  const orphan = await requireUser(
    requestFor({ id: "99", login: "gone", role: "reader" }),
    { database, sessionSecret: SECRET },
  );
  assert.deepEqual(orphan, { status: 401, error: "Authentication required" });

  const wrongSecret = await requireUser(requestFor(librarian), {
    database,
    sessionSecret: "other-secret",
  });
  assert.deepEqual(wrongSecret, { status: 401, error: "Authentication required" });
});

test("the session cookie is recognized among other cookies", async () => {
  const database = databaseFor([librarian]);
  const token = createSessionToken(librarian.id, SECRET);
  const request = {
    method: "GET",
    headers: { cookie: `theme=dark; dl_session=${token}; lang=ru` },
    body: undefined,
  };
  const access = await requireUser(request, { database, sessionSecret: SECRET });
  if (isHttpError(access)) {
    throw new Error("expected the librarian session");
  }
  assert.equal(access.user.id, librarian.id);
  assert.equal(access.sessionToken, token);
});

test("deny uses one body for 400, 401, 403, and 404", () => {
  const errors = [
    { status: 400 as const, error: "Invalid CSRF token" },
    { status: 401 as const, error: "Authentication required" },
    { status: 403 as const, error: "Forbidden" },
    { status: 404 as const, error: "Not found" },
  ];
  for (const error of errors) {
    assert.deepEqual(responseFor(error), {
      statusCode: error.status,
      payload: { error: error.error },
    });
  }
});

test("a CSRF token from another session is rejected, and only mutations are checked", async () => {
  const database = databaseFor([librarian, reader]);
  const post = requestFor(librarian, "POST");
  const access = await requireUser(post, { database, sessionSecret: SECRET });
  const readerAccess = await requireUser(requestFor(reader, "POST"), {
    database,
    sessionSecret: SECRET,
  });
  if (isHttpError(access) || isHttpError(readerAccess)) {
    throw new Error("expected both sessions");
  }

  const foreignToken = csrfTokenForSession(readerAccess.sessionToken, SECRET);
  assert.equal(
    rejectCookieMutation(
      { ...post, headers: { ...post.headers, "x-csrf-token": foreignToken } },
      access.sessionToken,
      SECRET,
    )?.status,
    400,
  );
  assert.equal(
    rejectCookieMutation(
      { ...post, headers: { ...post.headers, "x-csrf-token": "" }, body: { _csrf: "" } },
      access.sessionToken,
      SECRET,
    )?.status,
    400,
  );

  for (const method of ["PUT", "PATCH", "DELETE"]) {
    assert.equal(
      rejectCookieMutation(requestFor(librarian, method), access.sessionToken, SECRET)?.status,
      400,
    );
  }
  for (const method of ["HEAD", "OPTIONS"]) {
    assert.equal(
      rejectCookieMutation(requestFor(librarian, method), access.sessionToken, SECRET),
      null,
    );
    assert.equal(isSafeMethod(method), true);
  }
});

test("plain template text stays intact and non-identifiers are not substituted", () => {
  assert.equal(escapeHtml("Kolobok"), "Kolobok");
  assert.equal(renderTemplate("Hello {{ name }}", { name: "A & B" }), "Hello A &amp; B");
  assert.equal(renderTemplate("{{ not-a-name }}", { name: "x" }), "{{ not-a-name }}");
});
