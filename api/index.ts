import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OpsConsoleDataProvider,
  createOpsConsoleRequestHandler,
  loadOpsConsoleConfig,
  type OpsConsoleRequestHandler,
} from '../apps/ops-console/src/index.js';

/**
 * Build a sanitized Proof-Mode-only environment view for Vercel Functions.
 *
 * Security invariants:
 * - Unconditionally forces `OPS_CONSOLE_MODE = 'proof'`.
 * - Never reads or forwards `OPS_CONSOLE_CONTROL_PLANE_URL`, `OPS_CONSOLE_API_KEY`,
 *   `OPS_CONSOLE_VAULT_ID`, `DATABASE_URL`, or any Stellar secret key.
 * - Bounds RPC/Horizon timeout to <= 5,000 ms for serverless reliability.
 */
export function buildVercelProofEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    OPS_CONSOLE_MODE: 'proof',
    OPS_CONSOLE_HOST: '127.0.0.1',
    OPS_CONSOLE_PORT: '0',
    OPS_CONSOLE_REQUEST_TIMEOUT_MS: env['OPS_CONSOLE_REQUEST_TIMEOUT_MS'] ?? '5000',
    OPS_CONSOLE_VERIFY_CACHE_TTL_MS: env['OPS_CONSOLE_VERIFY_CACHE_TTL_MS'] ?? '60000',
    OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY: env['OPS_CONSOLE_ENABLE_LIVE_CHAIN_VERIFY'] ?? 'true',
    ...(env['OPS_CONSOLE_SOROBAN_RPC_URL']
      ? { OPS_CONSOLE_SOROBAN_RPC_URL: env['OPS_CONSOLE_SOROBAN_RPC_URL'] }
      : {}),
    ...(env['OPS_CONSOLE_HORIZON_URL']
      ? { OPS_CONSOLE_HORIZON_URL: env['OPS_CONSOLE_HORIZON_URL'] }
      : {}),
  };
}

export function createVercelOpsConsoleHandler(
  env: NodeJS.ProcessEnv = process.env,
): OpsConsoleRequestHandler {
  const runtime = loadOpsConsoleConfig(buildVercelProofEnv(env));
  const provider = new OpsConsoleDataProvider({
    config: runtime.config,
    serverApiKey: null,
  });
  return createOpsConsoleRequestHandler({
    config: runtime.config,
    provider,
  });
}

let cachedHandler: OpsConsoleRequestHandler | null = null;

function getCachedHandler(): OpsConsoleRequestHandler {
  if (cachedHandler === null) {
    cachedHandler = createVercelOpsConsoleHandler(process.env);
  }
  return cachedHandler;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await getCachedHandler()(req, res);
}
