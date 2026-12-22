import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatVerifyTestnetReport, runVerifyTestnet } from './verify-testnet-lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const report = await runVerifyTestnet({ repoRoot });
  console.log(formatVerifyTestnetReport(report));
  process.exitCode = report.allPassed ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error('Read-only Testnet verification failed with unexpected error:', err);
  process.exitCode = 1;
});
