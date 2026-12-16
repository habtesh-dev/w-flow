import fs from 'node:fs';
import path from 'node:path';
import pino, { type Logger } from 'pino';
import { z } from 'zod';

const DbEnvSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
      'DATABASE_URL must start with postgres:// or postgresql://',
    ),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

export type DbEnvConfig = z.infer<typeof DbEnvSchema>;

/**
 * Load key=value pairs from a local .env file without overriding already-set process.env variables.
 */
export function loadLocalEnvFile(envFilePath: string = path.resolve(process.cwd(), '.env')): void {
  if (!fs.existsSync(envFilePath)) {
    return;
  }
  const content = fs.readFileSync(envFilePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function loadDbEnv(
  env: NodeJS.ProcessEnv = process.env,
  { loadDotEnv = true }: { loadDotEnv?: boolean } = {},
): DbEnvConfig {
  if (loadDotEnv) {
    loadLocalEnvFile();
  }
  return DbEnvSchema.parse({
    DATABASE_URL: env['DATABASE_URL'],
    LOG_LEVEL: env['LOG_LEVEL'] ?? 'info',
  });
}

export function createDbLogger(level: DbEnvConfig['LOG_LEVEL'] = 'info'): Logger {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'authorization',
        'DATABASE_URL',
        'password',
        'secret',
        '*.password',
        '*.secret',
        '*.connectionString',
      ],
      censor: '[REDACTED]',
    },
  });
}
