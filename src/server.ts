import { buildApp } from './app.js';

import { readProfile } from './embedding/profile.js';

const indexing = await readProfile().catch((error: Error) => {
  console.warn("Embedding configuration disabled:", error.message);
  return null;
});
if (indexing?.counterMode === "estimated") {
  console.warn("Embedding budget uses a grapheme estimate. Model token counts have not been verified.");
}
const app = buildApp({ indexing });
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);

async function start(): Promise<void> {
  try {
    await app.listen({ host, port });
  } catch (error) {
    app.log.error(error);
    await app.close();
    process.exitCode = 1;
  }
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'Shutting down');
  await app.close();
}

process.once('SIGINT', () => {
  void shutdown('SIGINT');
});

process.once('SIGTERM', () => {
  void shutdown('SIGTERM');
});

void start();
