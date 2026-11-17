import assert from "node:assert/strict";
import test from "node:test";

import { assertSafeTestDatabaseUrls } from "./database.js";

test("test database lifecycle requires a distinct test URL", () => {
  assert.throws(
    () => assertSafeTestDatabaseUrls("", "postgres://localhost/app"),
    /TEST_DATABASE_URL must be set/,
  );
  assert.throws(
    () =>
      assertSafeTestDatabaseUrls(
        "postgres://localhost/app",
        "postgres://localhost/app",
      ),
    /TEST_DATABASE_URL must differ/,
  );
  assert.equal(
    assertSafeTestDatabaseUrls(
      "postgres://localhost/app_test",
      "postgres://localhost/app",
    ),
    "postgres://localhost/app_test",
  );
});
