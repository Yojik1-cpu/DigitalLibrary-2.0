import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";

const configuredDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

function databaseNameFromUrl(databaseUrl: string, databaseName: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export type TestDatabase = {
  pool: Pool;
  close: () => Promise<void>;
};

export async function createTestDatabase(): Promise<TestDatabase> {
  if (!configuredDatabaseUrl) {
    throw new Error(
      "TEST_DATABASE_URL or DATABASE_URL must be set to run PostgreSQL tests",
    );
  }

  const databaseName = `digital_library_test_${process.pid}_${randomUUID().replaceAll("-", "")}`;
  const adminDatabaseUrl = databaseNameFromUrl(configuredDatabaseUrl, "postgres");
  const testDatabaseUrl = databaseNameFromUrl(configuredDatabaseUrl, databaseName);
  const admin = new Client({ connectionString: adminDatabaseUrl });

  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
  } finally {
    await admin.end();
  }

  const pool = new Pool({ connectionString: testDatabaseUrl });
  let closed = false;

  return {
    pool,
    close: async () => {
      if (closed) {
        return;
      }

      closed = true;
      await pool.end();

      const cleanup = new Client({ connectionString: adminDatabaseUrl });
      await cleanup.connect();
      try {
        await cleanup.query(
          `DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`,
        );
      } finally {
        await cleanup.end();
      }
    },
  };
}
