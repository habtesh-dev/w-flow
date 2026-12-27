import { loadOpsConsoleConfig } from './config.js';
import { createOpsConsoleServer } from './server.js';
import { OpsConsoleDataProvider } from './upstream-client.js';

async function main(): Promise<void> {
  const runtime = loadOpsConsoleConfig(process.env);
  const provider = new OpsConsoleDataProvider({
    config: runtime.config,
    serverApiKey: runtime.serverApiKey,
  });
  const server = createOpsConsoleServer({
    config: runtime.config,
    provider,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(runtime.config.port, runtime.config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : runtime.config.port;
  console.log(
    JSON.stringify({
      event: 'ops_console_started',
      mode: runtime.config.mode,
      readOnly: true,
      host: runtime.config.host,
      port: boundPort,
    }),
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: 'ops_console_stopping', signal }));
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  console.error('W-Flow ops-console fatal startup error:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
