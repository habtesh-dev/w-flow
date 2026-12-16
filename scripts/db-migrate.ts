import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbLogger, createDbPool, loadDbEnv, runMigrations } from '../packages/db/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultMigrationsDir = path.resolve(__dirname, '..', 'db', 'migrations');

async function main(): Promise<void> {
  const env = loadDbEnv();
  const logger = createDbLogger(env.LOG_LEVEL);
  const pool = createDbPool(env.DATABASE_URL);

  try {
    const summary = await runMigrations(pool, defaultMigrationsDir, logger);
    logger.info(summary, 'Migration runner completed');
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error('Migration runner failed:', err);
  process.exitCode = 1;
});
