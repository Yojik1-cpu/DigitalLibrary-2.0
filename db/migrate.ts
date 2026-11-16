import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const migrationsDirectory = path.dirname(fileURLToPath(import.meta.url));

export async function migrate(database: Pool): Promise<void> {
  await database.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort();
  const client = await database.connect();

  try {
    for (const migrationFile of migrationFiles) {
      const id = migrationFile.slice(0, -".sql".length);
      const sql = await readFile(path.join(migrationsDirectory, migrationFile), "utf8");

      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [2816]);
        const applied = await client.query(
          "SELECT 1 FROM schema_migrations WHERE id = $1",
          [id],
        );

        if (applied.rowCount === 0) {
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  import("../src/db.js")
    .then(({ pool }) => migrate(pool).then(() => pool.end()))
    .catch(async (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}
