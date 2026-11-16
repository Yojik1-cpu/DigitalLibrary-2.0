import assert from "node:assert/strict";
import test from "node:test";

import { shouldRunMigrationCli } from "../db/migrate.js";

const modulePath = "C:\\repo\\db\\migrate.ts";

test("migration CLI detection handles tsx script arguments and explicit run flag", () => {
  assert.equal(
    shouldRunMigrationCli(["node", "tsx-cli", modulePath], modulePath),
    true,
  );
  assert.equal(
    shouldRunMigrationCli(["node", "other-script.ts"], modulePath),
    false,
  );
  assert.equal(
    shouldRunMigrationCli(["node", "--run"], modulePath),
    true,
  );
});
