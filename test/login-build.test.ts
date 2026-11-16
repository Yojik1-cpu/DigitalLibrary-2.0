import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";

test("production build includes the login template", async () => {
  await assert.doesNotReject(access("dist/views/login.html"));
});
