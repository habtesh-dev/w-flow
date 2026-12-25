import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Contract, xdr } from '@stellar/stellar-sdk';
import { extractExecutableWasmHashHex } from '../packages/core/src/index.js';

export const EXPECTED_WASM_SHA256 =
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003';

export const PRIMARY_TESTNET_CONTRACT_ID =
  'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY';

export const DEFAULT_HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const DEFAULT_SOROBAN_RPC_URL = 'https://soroban-testnet.stellar.org';
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export const STROOPS_PER_XLM = 10_000_000n;

export interface HistoricalTestnetTxSpec {
  readonly id: string;
  readonly label: string;
  readonly hash: string;
  readonly documentedAmountXlm: string | null;
}

export const HISTORICAL_TESTNET_TRANSACTIONS: readonly HistoricalTestnetTxSpec[] = [
  {
    id: 'tx_deploy',
    label: 'WFlowVault deployment',
    hash: '9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27',
    documentedAmountXlm: null,
  },
  {
    id: 'tx_cap84_deposit_1',
    label: 'CAP-84 deposit #1 (documented: 25 XLM)',
    hash: '62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f',
    documentedAmountXlm: '25',
  },
  {
    id: 'tx_bare_deposit',
    label: 'Bare deposit (documented: 5 XLM, quarantined per demo evidence)',
    hash: '5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f',
    documentedAmountXlm: '5',
  },
  {
    id: 'tx_settlement_1',
    label: 'Settlement batch #1 (documented: 25 XLM)',
    hash: '1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83',
    documentedAmountXlm: '25',
  },
  {
    id: 'tx_cap84_deposit_2',
    label: 'CAP-84 deposit #2 (documented: 15 XLM)',
    hash: 'abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005',
    documentedAmountXlm: '15',
  },
  {
    id: 'tx_settlement_2',
    label: 'Settlement batch #2 after recovery (documented: 15 XLM)',
    hash: '33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b',
    documentedAmountXlm: '15',
  },
];

export interface DocumentedDemoEvidence {
  readonly cap84DepositsStroops: readonly [bigint, bigint];
  readonly bareDepositQuarantinedStroops: bigint;
  readonly settlementBatchesStroops: readonly [bigint, bigint];
  readonly expectedAttributedAndSweptTotalStroops: bigint;
}

export const DOCUMENTED_DEMO_EVIDENCE: DocumentedDemoEvidence = {
  cap84DepositsStroops: [25n * STROOPS_PER_XLM, 15n * STROOPS_PER_XLM],
  bareDepositQuarantinedStroops: 5n * STROOPS_PER_XLM,
  settlementBatchesStroops: [25n * STROOPS_PER_XLM, 15n * STROOPS_PER_XLM],
  expectedAttributedAndSweptTotalStroops: 40n * STROOPS_PER_XLM,
};

export type VerificationCheckStatus = 'PASS' | 'FAIL' | 'SKIPPED';

export interface VerificationCheckResult {
  readonly id: string;
  readonly label: string;
  readonly status: VerificationCheckStatus;
  readonly passed: boolean;
  readonly detail: string;
}

export interface VerifyTestnetReport {
  readonly allPassed: boolean;
  readonly passedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly checks: readonly VerificationCheckResult[];
}

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface VerifyTestnetOptions {
  readonly repoRoot: string;
  readonly manifestPath?: string;
  readonly wasmPathOverride?: string;
  readonly expectedWasmSha256?: string;
  readonly contractId?: string;
  readonly horizonUrl?: string;
  readonly sorobanRpcUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
  readonly transactions?: readonly HistoricalTestnetTxSpec[];
  readonly evidence?: DocumentedDemoEvidence;
}

interface WasmManifest {
  readonly wasmPath: string;
  readonly expectedWasmSha256: string;
  readonly expectedWasmSizeBytes: number;
}

function formatXlm(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_XLM;
  const frac = stroops % STROOPS_PER_XLM;
  if (frac === 0n) {
    return `${whole.toString()} XLM`;
  }
  return `${whole.toString()}.${frac.toString().padStart(7, '0').replace(/0+$/, '')} XLM`;
}

function describeUnknownError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return `request timed out (${err.message})`;
    }
    return err.message;
  }
  return String(err);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseWasmManifest(raw: unknown): WasmManifest {
  if (!isPlainRecord(raw)) {
    throw new Error('wasm-manifest.json must be a JSON object');
  }
  const wasmPath = raw['wasmPath'];
  const expectedWasmSha256 = raw['expectedWasmSha256'];
  const expectedWasmSizeBytes = raw['expectedWasmSizeBytes'];
  if (typeof wasmPath !== 'string' || wasmPath.trim().length === 0) {
    throw new Error('wasm-manifest.json missing non-empty wasmPath');
  }
  if (typeof expectedWasmSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedWasmSha256)) {
    throw new Error('wasm-manifest.json missing valid 64-hex expectedWasmSha256');
  }
  if (
    typeof expectedWasmSizeBytes !== 'number' ||
    !Number.isSafeInteger(expectedWasmSizeBytes) ||
    expectedWasmSizeBytes <= 0
  ) {
    throw new Error('wasm-manifest.json missing valid positive expectedWasmSizeBytes');
  }
  return {
    wasmPath,
    expectedWasmSha256: expectedWasmSha256.toLowerCase(),
    expectedWasmSizeBytes,
  };
}

export interface PinnedManifestVerificationResult {
  readonly check: VerificationCheckResult;
  readonly manifest: WasmManifest | null;
}

export async function verifyPinnedWasmManifest(options: {
  readonly repoRoot: string;
  readonly manifestPath?: string;
  readonly expectedWasmSha256?: string;
}): Promise<PinnedManifestVerificationResult> {
  const expectedDigest = (options.expectedWasmSha256 ?? EXPECTED_WASM_SHA256).toLowerCase();
  const manifestPath =
    options.manifestPath ??
    path.resolve(options.repoRoot, 'contracts', 'wflow-vault', 'wasm-manifest.json');

  let manifest: WasmManifest;
  try {
    const manifestText = await readFile(manifestPath, 'utf8');
    manifest = parseWasmManifest(JSON.parse(manifestText) as unknown);
  } catch (err) {
    return {
      manifest: null,
      check: {
        id: 'manifest_integrity',
        label: 'Pinned WFlowVault v1 Wasm manifest',
        status: 'FAIL',
        passed: false,
        detail: `Failed to read/parse manifest at ${manifestPath}: ${describeUnknownError(err)}`,
      },
    };
  }

  if (manifest.expectedWasmSha256 !== expectedDigest) {
    return {
      manifest: null,
      check: {
        id: 'manifest_integrity',
        label: 'Pinned WFlowVault v1 Wasm manifest',
        status: 'FAIL',
        passed: false,
        detail: `Manifest expectedWasmSha256 (${manifest.expectedWasmSha256}) differs from expected (${expectedDigest})`,
      },
    };
  }

  return {
    manifest,
    check: {
      id: 'manifest_integrity',
      label: 'Pinned WFlowVault v1 Wasm manifest',
      status: 'PASS',
      passed: true,
      detail: `Manifest pins SHA-256 ${manifest.expectedWasmSha256} (${manifest.expectedWasmSizeBytes} bytes, path ${manifest.wasmPath})`,
    },
  };
}

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

export async function verifyLocalWasmBinary(options: {
  readonly repoRoot: string;
  readonly manifest: WasmManifest | null;
  readonly wasmPathOverride?: string;
}): Promise<VerificationCheckResult> {
  if (options.manifest === null) {
    return {
      id: 'local_wasm_integrity',
      label: 'Local WFlowVault v1 Wasm binary integrity',
      status: 'FAIL',
      passed: false,
      detail: 'Cannot verify local Wasm binary because pinned manifest validation failed',
    };
  }

  const manifest = options.manifest;
  const wasmPath =
    options.wasmPathOverride ?? path.resolve(options.repoRoot, manifest.wasmPath);

  let wasmBytes: Buffer;
  try {
    wasmBytes = await readFile(wasmPath);
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        id: 'local_wasm_integrity',
        label: 'Local WFlowVault v1 Wasm binary integrity',
        status: 'SKIPPED',
        passed: false,
        detail:
          `Local Wasm binary not present at ${manifest.wasmPath} ` +
          '(target/ is gitignored on a fresh clone; build with Rust to verify local binary). ' +
          'Local binary was NOT verified.',
      };
    }
    return {
      id: 'local_wasm_integrity',
      label: 'Local WFlowVault v1 Wasm binary integrity',
      status: 'FAIL',
      passed: false,
      detail: `Failed to read local Wasm binary at ${wasmPath}: ${describeUnknownError(err)}`,
    };
  }

  const actualSha256 = createHash('sha256').update(wasmBytes).digest('hex');
  if (actualSha256 !== manifest.expectedWasmSha256) {
    return {
      id: 'local_wasm_integrity',
      label: 'Local WFlowVault v1 Wasm binary integrity',
      status: 'FAIL',
      passed: false,
      detail: `SHA-256 mismatch for ${wasmPath}: expected ${manifest.expectedWasmSha256}, got ${actualSha256}`,
    };
  }

  if (wasmBytes.length !== manifest.expectedWasmSizeBytes) {
    return {
      id: 'local_wasm_integrity',
      label: 'Local WFlowVault v1 Wasm binary integrity',
      status: 'FAIL',
      passed: false,
      detail: `Size mismatch for ${wasmPath}: expected ${manifest.expectedWasmSizeBytes} bytes, got ${wasmBytes.length} bytes`,
    };
  }

  return {
    id: 'local_wasm_integrity',
    label: 'Local WFlowVault v1 Wasm binary integrity',
    status: 'PASS',
    passed: true,
    detail: `Local binary SHA-256 ${actualSha256} (${wasmBytes.length} bytes) matches pinned manifest at ${manifest.wasmPath}`,
  };
}

export async function verifyPinnedWasmArtifact(options: {
  readonly repoRoot: string;
  readonly manifestPath?: string;
  readonly wasmPathOverride?: string;
  readonly expectedWasmSha256?: string;
}): Promise<VerificationCheckResult> {
  const manifestResult = await verifyPinnedWasmManifest({
    repoRoot: options.repoRoot,
    ...(options.manifestPath !== undefined ? { manifestPath: options.manifestPath } : {}),
    ...(options.expectedWasmSha256 !== undefined
      ? { expectedWasmSha256: options.expectedWasmSha256 }
      : {}),
  });
  if (manifestResult.manifest === null) {
    return manifestResult.check;
  }
  return verifyLocalWasmBinary({
    repoRoot: options.repoRoot,
    manifest: manifestResult.manifest,
    ...(options.wasmPathOverride !== undefined
      ? { wasmPathOverride: options.wasmPathOverride }
      : {}),
  });
}

export async function verifyPrimaryTestnetContract(options: {
  readonly contractId?: string;
  readonly expectedWasmSha256?: string;
  readonly sorobanRpcUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
}): Promise<VerificationCheckResult> {
  const contractId = options.contractId ?? PRIMARY_TESTNET_CONTRACT_ID;
  const expectedDigest = (options.expectedWasmSha256 ?? EXPECTED_WASM_SHA256).toLowerCase();
  const sorobanRpcUrl = options.sorobanRpcUrl ?? DEFAULT_SOROBAN_RPC_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchFn: FetchLike = options.fetchFn ?? ((input, init) => fetch(input, init));
  const checkLabel = `On-chain deployed contract & Wasm hash (${contractId})`;

  if (!/^[0-9a-f]{64}$/.test(expectedDigest)) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Invalid expected Wasm SHA-256 digest: ${expectedDigest}`,
    };
  }

  let instanceKeyXdr: string;
  let contractCodeKeyXdr: string;
  try {
    instanceKeyXdr = new Contract(contractId).getFootprint().toXDR('base64');
    contractCodeKeyXdr = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: Buffer.from(expectedDigest, 'hex') }),
    ).toXDR('base64');
  } catch (err) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Invalid contract ID or Wasm hash: ${describeUnknownError(err)}`,
    };
  }

  let response: Response;
  try {
    response = await fetchFn(sorobanRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getLedgerEntries',
        params: { keys: [instanceKeyXdr, contractCodeKeyXdr] },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Soroban RPC request failed: ${describeUnknownError(err)}`,
    };
  }

  if (!response.ok) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Soroban RPC returned HTTP ${response.status}`,
    };
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch (err) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Malformed Soroban RPC JSON response: ${describeUnknownError(err)}`,
    };
  }

  if (!isPlainRecord(payload)) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: 'Malformed Soroban RPC response: expected JSON object',
    };
  }

  if (payload['error'] !== undefined && payload['error'] !== null) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Soroban RPC returned JSON-RPC error: ${JSON.stringify(payload['error'])}`,
    };
  }

  const result = payload['result'];
  if (!isPlainRecord(result)) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: 'Malformed Soroban RPC response: missing result object',
    };
  }

  const latestLedger = result['latestLedger'];
  if (
    typeof latestLedger !== 'number' ||
    !Number.isSafeInteger(latestLedger) ||
    latestLedger <= 0
  ) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: 'Malformed Soroban RPC response: invalid latestLedger',
    };
  }

  const entries = result['entries'];
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Contract instance not found or archived on Stellar Testnet (latestLedger=${latestLedger})`,
    };
  }

  let onChainWasmHash: string | null = null;
  let onChainCodeHash: string | null = null;
  let onChainCodeActualSha256: string | null = null;
  let onChainCodeBytesLength: number | null = null;

  for (const entry of entries) {
    if (!isPlainRecord(entry) || typeof entry['xdr'] !== 'string') {
      return {
        id: 'primary_contract',
        label: checkLabel,
        status: 'FAIL',
        passed: false,
        detail: 'Malformed Soroban RPC response: ledger entry missing xdr string',
      };
    }

    try {
      const ledgerData = xdr.LedgerEntryData.fromXDR(entry['xdr'], 'base64');
      if (ledgerData.type === 'contractData') {
        const scVal = ledgerData.contractData.val;
        if (scVal.type !== 'scvContractInstance') {
          throw new Error(`Expected scvContractInstance ScVal, got ${scVal.type}`);
        }
        onChainWasmHash = extractExecutableWasmHashHex(scVal.instance).toLowerCase();
      } else if (ledgerData.type === 'contractCode') {
        const codeEntry = ledgerData.contractCode;
        onChainCodeHash = Buffer.from(codeEntry.hash.value).toString('hex').toLowerCase();
        const codeBytes = Buffer.from(codeEntry.code);
        onChainCodeBytesLength = codeBytes.length;
        onChainCodeActualSha256 = createHash('sha256').update(codeBytes).digest('hex');
      } else {
        throw new Error(`Unexpected ledger entry type: ${ledgerData.type}`);
      }
    } catch (err) {
      return {
        id: 'primary_contract',
        label: checkLabel,
        status: 'FAIL',
        passed: false,
        detail: `Malformed ContractInstance/ContractCode XDR: ${describeUnknownError(err)}`,
      };
    }
  }

  if (onChainWasmHash === null) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `Contract instance not found or archived on Stellar Testnet (latestLedger=${latestLedger})`,
    };
  }

  if (onChainWasmHash !== expectedDigest) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `On-chain Wasm hash mismatch: expected ${expectedDigest}, got ${onChainWasmHash}`,
    };
  }

  if (onChainCodeHash === null || onChainCodeActualSha256 === null) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `On-chain ContractCode Wasm entry (${expectedDigest}) not found or archived on Stellar Testnet (latestLedger=${latestLedger})`,
    };
  }

  if (onChainCodeHash !== expectedDigest || onChainCodeActualSha256 !== expectedDigest) {
    return {
      id: 'primary_contract',
      label: checkLabel,
      status: 'FAIL',
      passed: false,
      detail: `On-chain ContractCode Wasm hash mismatch: expected ${expectedDigest}, entryHash=${onChainCodeHash}, computedSha256=${onChainCodeActualSha256}`,
    };
  }

  return {
    id: 'primary_contract',
    label: checkLabel,
    status: 'PASS',
    passed: true,
    detail:
      `Contract instance and ContractCode Wasm entry (${onChainCodeBytesLength} bytes) live on Stellar Testnet ` +
      `(latestLedger=${latestLedger}), on-chain Wasm SHA-256 matches pinned manifest (${onChainWasmHash})`,
  };
}

export async function verifyHorizonTransaction(
  tx: HistoricalTestnetTxSpec,
  options: {
    readonly horizonUrl?: string;
    readonly timeoutMs?: number;
    readonly fetchFn?: FetchLike;
  } = {},
): Promise<VerificationCheckResult> {
  const horizonUrl = (options.horizonUrl ?? DEFAULT_HORIZON_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchFn: FetchLike = options.fetchFn ?? ((input, init) => fetch(input, init));
  const url = `${horizonUrl}/transactions/${tx.hash}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Horizon request failed: ${describeUnknownError(err)}`,
    };
  }

  if (response.status === 404) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Transaction not found on Stellar Testnet Horizon (HTTP 404)`,
    };
  }

  if (!response.ok) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Horizon returned HTTP ${response.status}`,
    };
  }

  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch (err) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Malformed Horizon JSON response: ${describeUnknownError(err)}`,
    };
  }

  if (!isPlainRecord(body)) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: 'Malformed Horizon response: expected JSON object',
    };
  }

  const returnedHash =
    typeof body['hash'] === 'string'
      ? body['hash']
      : typeof body['id'] === 'string'
        ? body['id']
        : null;

  if (returnedHash === null || returnedHash.toLowerCase() !== tx.hash.toLowerCase()) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Malformed Horizon response: hash mismatch (received=${String(returnedHash)})`,
    };
  }

  const successful = body['successful'];
  if (typeof successful !== 'boolean') {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: 'Malformed Horizon response: missing boolean successful field',
    };
  }

  if (!successful) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: 'Transaction was recorded on Horizon with successful=false',
    };
  }

  const ledger = body['ledger'];
  if (
    ledger !== undefined &&
    (typeof ledger !== 'number' || !Number.isSafeInteger(ledger) || ledger <= 0)
  ) {
    return {
      id: tx.id,
      label: `${tx.label} (${tx.hash})`,
      status: 'FAIL',
      passed: false,
      detail: `Malformed Horizon response: invalid ledger (${String(ledger)})`,
    };
  }

  const ledgerSuffix = typeof ledger === 'number' ? `, ledger=${ledger}` : '';
  return {
    id: tx.id,
    label: `${tx.label} (${tx.hash})`,
    status: 'PASS',
    passed: true,
    detail: `HTTP ${response.status}, successful=true${ledgerSuffix}`,
  };
}

export function verifyDocumentedEvidenceConsistency(
  evidence: DocumentedDemoEvidence = DOCUMENTED_DEMO_EVIDENCE,
): VerificationCheckResult {
  const [dep1, dep2] = evidence.cap84DepositsStroops;
  const [batch1, batch2] = evidence.settlementBatchesStroops;
  const bare = evidence.bareDepositQuarantinedStroops;
  const expectedTotal = evidence.expectedAttributedAndSweptTotalStroops;

  const expectedDep1 = 25n * STROOPS_PER_XLM;
  const expectedDep2 = 15n * STROOPS_PER_XLM;
  const expectedBare = 5n * STROOPS_PER_XLM;
  const expectedSum = 40n * STROOPS_PER_XLM;

  const cap84Sum = dep1 + dep2;
  const settlementSum = batch1 + batch2;

  if (
    dep1 !== expectedDep1 ||
    dep2 !== expectedDep2 ||
    bare !== expectedBare ||
    batch1 !== expectedDep1 ||
    batch2 !== expectedDep2 ||
    expectedTotal !== expectedSum ||
    cap84Sum !== expectedTotal ||
    settlementSum !== expectedTotal
  ) {
    return {
      id: 'evidence_consistency',
      label: 'Documented demo evidence consistency',
      status: 'FAIL',
      passed: false,
      detail:
        `Documented amount/arithmetic mismatch: CAP-84 deposits=${formatXlm(dep1)}+${formatXlm(dep2)}=${formatXlm(cap84Sum)}, ` +
        `settlements=${formatXlm(batch1)}+${formatXlm(batch2)}=${formatXlm(settlementSum)}, ` +
        `quarantined bare=${formatXlm(bare)}, expected total=${formatXlm(expectedTotal)}`,
    };
  }

  return {
    id: 'evidence_consistency',
    label: 'Documented demo evidence consistency',
    status: 'PASS',
    passed: true,
    detail:
      `CAP-84 deposits (${formatXlm(dep1)} + ${formatXlm(dep2)} = ${formatXlm(cap84Sum)}) match ` +
      `settlement batches (${formatXlm(batch1)} + ${formatXlm(batch2)} = ${formatXlm(settlementSum)}, delta=0); ` +
      `bare deposit (${formatXlm(bare)}) is classified as quarantined per documented demo evidence ` +
      `(note: application-level quarantine/settlement behavior is NOT inferred solely from Horizon successful=true responses)`,
  };
}

export async function runVerifyTestnet(
  options: VerifyTestnetOptions,
): Promise<VerifyTestnetReport> {
  const manifestResult = await verifyPinnedWasmManifest({
    repoRoot: options.repoRoot,
    ...(options.manifestPath !== undefined ? { manifestPath: options.manifestPath } : {}),
    ...(options.expectedWasmSha256 !== undefined
      ? { expectedWasmSha256: options.expectedWasmSha256 }
      : {}),
  });

  const expectedOnChainDigest =
    manifestResult.manifest?.expectedWasmSha256 ?? options.expectedWasmSha256;

  const contractCheck = await verifyPrimaryTestnetContract({
    ...(options.contractId !== undefined ? { contractId: options.contractId } : {}),
    ...(expectedOnChainDigest !== undefined
      ? { expectedWasmSha256: expectedOnChainDigest }
      : {}),
    ...(options.sorobanRpcUrl !== undefined ? { sorobanRpcUrl: options.sorobanRpcUrl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
  });

  const localWasmCheck = await verifyLocalWasmBinary({
    repoRoot: options.repoRoot,
    manifest: manifestResult.manifest,
    ...(options.wasmPathOverride !== undefined
      ? { wasmPathOverride: options.wasmPathOverride }
      : {}),
  });

  const txSpecs = options.transactions ?? HISTORICAL_TESTNET_TRANSACTIONS;
  const txChecks: VerificationCheckResult[] = [];
  for (const tx of txSpecs) {
    txChecks.push(
      await verifyHorizonTransaction(tx, {
        ...(options.horizonUrl !== undefined ? { horizonUrl: options.horizonUrl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      }),
    );
  }

  const evidenceCheck = verifyDocumentedEvidenceConsistency(
    options.evidence ?? DOCUMENTED_DEMO_EVIDENCE,
  );

  const checks: readonly VerificationCheckResult[] = [
    manifestResult.check,
    contractCheck,
    localWasmCheck,
    ...txChecks,
    evidenceCheck,
  ];
  const passedCount = checks.filter((c) => c.status === 'PASS').length;
  const skippedCount = checks.filter((c) => c.status === 'SKIPPED').length;
  const failedCount = checks.filter((c) => c.status === 'FAIL').length;

  return {
    allPassed: failedCount === 0,
    passedCount,
    skippedCount,
    failedCount,
    checks,
  };
}

export function formatVerifyTestnetReport(report: VerifyTestnetReport): string {
  const lines: string[] = [
    'W-Flow Read-Only Stellar Testnet Verification',
    'Scope: Pinned Wasm manifest, on-chain deployed contract & Wasm hash, optional local Wasm binary integrity, historical Horizon tx checks, and documented evidence arithmetic.',
    'Notice: Read-only check only — no keys required, no Testnet transactions submitted, and does NOT reproduce the full E2E application demo.',
    '',
  ];

  for (const check of report.checks) {
    lines.push(`[${check.status}] ${check.label}`);
    lines.push(`       ${check.detail}`);
  }

  lines.push('');
  lines.push(
    `Result: ${report.allPassed ? 'PASS' : 'FAIL'} (${report.passedCount}/${report.checks.length} checks passed, ${report.skippedCount} skipped, ${report.failedCount} failed)`,
  );

  return lines.join('\n');
}
