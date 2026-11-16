import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const migrationsDirectory = path.dirname(fileURLToPath(import.meta.url));

export function shouldRunMigrationCli(
  argv = process.argv,
  modulePath = fileURLToPath(import.meta.url),
): boolean {
  if (argv.includes("--run")) {
    return true;
  }

  const resolvedModulePath = path.resolve(modulePath);
  return argv.slice(1).some((argument) => {
    try {
      const candidatePath = argument.startsWith("file:")
        ? fileURLToPath(argument)
        : argument;
      return path.resolve(candidatePath) === resolvedModulePath;
    } catch {
      return false;
    }
  });
}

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

async function runMigrationCli(): Promise<void> {
  const { pool } = await import("../src/db.js");
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}

if (shouldRunMigrationCli()) {
  runMigrationCli().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
