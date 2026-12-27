/**
 * Sanitized Historical Testnet Proof Dataset for apps/ops-console.
 *
 * All contract IDs, Wasm digests, transaction hashes, ledger numbers, and amounts
 * are sourced exclusively from committed repository evidence:
 *   - README.md
 *   - JUDGES.md
 *   - CLAIMS.md
 *   - contracts/wflow-vault/wasm-manifest.json
 *   - scripts/verify-testnet-lib.ts
 *
 * Rules:
 * - Zero fabricated customers, external references, W-addresses, or timestamps.
 * - Strictly labeled as HISTORICAL_TESTNET_EVIDENCE (never presented as live metrics).
 * - Zero imports from apps/demo-sandbox or any signer module.
 */

export const PINNED_WASM_SHA256 =
  '528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003';
export const PINNED_WASM_SIZE_BYTES = 16_524;
export const TESTNET_NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
export const TESTNET_NATIVE_XLM_SAC =
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const PRIMARY_PROOF_VAULT_CONTRACT_ID =
  'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY';

export function stellarExpertTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function stellarExpertContractUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}

export interface ConsoleDepositRecord {
  readonly depositId: string;
  readonly dataSource: 'HISTORICAL_TESTNET_EVIDENCE' | 'LIVE_CONTROL_PLANE';
  readonly customerRef: string | null;
  readonly customerId: string | null;
  readonly wAddress: string | null;
  readonly toMuxedId: string | null;
  readonly vaultId: string | null;
  readonly vaultContractId: string;
  readonly sacContractId: string;
  readonly assetLabel: string;
  readonly amountStroops: string;
  readonly classification: string;
  readonly status: string;
  readonly ledger: string;
  readonly txHash: string;
  readonly stellarExpertUrl: string;
  readonly sweepBatchId: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly note: string | null;
}

export interface ConsoleSettlementAttempt {
  readonly attemptId: string;
  readonly phase: string;
  readonly outcome: string;
  readonly rpcProviderId: string | null;
  readonly txHash: string | null;
  readonly observedChainLedger: string | null;
  readonly observedOnChainNonce: string | null;
  readonly vaultErrorCode: number | null;
  readonly createdAt: string | null;
}

export interface ConsoleSettlementRecord {
  readonly sweepBatchId: string;
  readonly dataSource: 'HISTORICAL_TESTNET_EVIDENCE' | 'LIVE_CONTROL_PLANE';
  readonly vaultId: string | null;
  readonly vaultContractId: string;
  readonly sacContractId: string;
  readonly assetLabel: string;
  readonly destinationAddress: string | null;
  readonly expectedNonce: string | null;
  readonly sweepId: string | null;
  readonly amountStroops: string;
  readonly isRescue: boolean;
  readonly state: string;
  readonly txHash: string | null;
  readonly stellarExpertUrl: string | null;
  readonly confirmedLedger: string | null;
  readonly feeStroops: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly deposits?: readonly { readonly depositId: string; readonly amountStroops: string }[];
  readonly attempts?: readonly ConsoleSettlementAttempt[];
  readonly note: string | null;
}

export interface ProofDeploymentSummary {
  readonly contractId: string;
  readonly stellarExpertUrl: string;
  readonly deploymentTxHash: string;
  readonly deploymentTxUrl: string;
  readonly deploymentLedger: string;
  readonly pinnedWasmSha256: string;
  readonly pinnedWasmSizeBytes: number;
  readonly network: 'Stellar Testnet';
  readonly networkPassphrase: string;
  readonly xlmSacContractId: string;
  readonly recordedDateLabel: string;
}

export const PRIMARY_PROOF_DEPLOYMENT: ProofDeploymentSummary = {
  contractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
  stellarExpertUrl: stellarExpertContractUrl(PRIMARY_PROOF_VAULT_CONTRACT_ID),
  deploymentTxHash: '9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27',
  deploymentTxUrl: stellarExpertTxUrl(
    '9f4c8243fa09342dfde06b7c5da060670469ec768c3475988d703b6c29768a27',
  ),
  deploymentLedger: '6373186',
  pinnedWasmSha256: PINNED_WASM_SHA256,
  pinnedWasmSizeBytes: PINNED_WASM_SIZE_BYTES,
  network: 'Stellar Testnet',
  networkPassphrase: TESTNET_NETWORK_PASSPHRASE,
  xlmSacContractId: TESTNET_NATIVE_XLM_SAC,
  recordedDateLabel: 'December 21, 2026 (Clean-Clone E2E Verification)',
};

export const PROOF_DEPOSITS: readonly ConsoleDepositRecord[] = [
  {
    depositId: 'proof-e2e-deposit-2',
    dataSource: 'HISTORICAL_TESTNET_EVIDENCE',
    customerRef: null,
    customerId: null,
    wAddress: null,
    toMuxedId: null,
    vaultId: null,
    vaultContractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    sacContractId: TESTNET_NATIVE_XLM_SAC,
    assetLabel: 'XLM (Testnet Native SAC)',
    amountStroops: '150000000',
    classification: 'ATTRIBUTED',
    status: 'SWEPT',
    ledger: '6373195',
    txHash: 'abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005',
    stellarExpertUrl: stellarExpertTxUrl(
      'abafc13ae554552f251f7fdfedbb189a4c313a182e0f68bc6c685bbef05a3005',
    ),
    sweepBatchId: 'proof-e2e-settlement-2',
    createdAt: null,
    updatedAt: null,
    note: 'Second CAP-84 deposit (15 XLM, Memo.none()) in the documented clean-clone E2E run; swept after Settler restart recovery.',
  },
  {
    depositId: 'proof-e2e-bare-deposit',
    dataSource: 'HISTORICAL_TESTNET_EVIDENCE',
    customerRef: null,
    customerId: null,
    wAddress: null,
    toMuxedId: null,
    vaultId: null,
    vaultContractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    sacContractId: TESTNET_NATIVE_XLM_SAC,
    assetLabel: 'XLM (Testnet Native SAC)',
    amountStroops: '50000000',
    classification: 'UNATTRIBUTED_NO_MUXED_ID',
    status: 'QUARANTINED',
    ledger: '6373191',
    txHash: '5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f',
    stellarExpertUrl: stellarExpertTxUrl(
      '5ebce357bafa3748035908d90f58edd22b941e43b0275571186d65e9ac4d913f',
    ),
    sweepBatchId: null,
    createdAt: null,
    updatedAt: null,
    note: 'Bare C-address deposit (5 XLM) with no CAP-84 muxed ID; quarantined fail-closed by Indexer and excluded from settlement sweeps.',
  },
  {
    depositId: 'proof-e2e-deposit-1',
    dataSource: 'HISTORICAL_TESTNET_EVIDENCE',
    customerRef: null,
    customerId: null,
    wAddress: null,
    toMuxedId: null,
    vaultId: null,
    vaultContractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    sacContractId: TESTNET_NATIVE_XLM_SAC,
    assetLabel: 'XLM (Testnet Native SAC)',
    amountStroops: '250000000',
    classification: 'ATTRIBUTED',
    status: 'SWEPT',
    ledger: '6373190',
    txHash: '62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f',
    stellarExpertUrl: stellarExpertTxUrl(
      '62c1cc57dc5487bbc7dd7a92d2e8875cbd184221de6dedc8d247715c49acf31f',
    ),
    sweepBatchId: 'proof-e2e-settlement-1',
    createdAt: null,
    updatedAt: null,
    note: 'First CAP-84 deposit (25 XLM, Memo.none()) in the documented clean-clone E2E run; attributed and swept in Settlement Batch #1.',
  },
];

export const PROOF_SETTLEMENTS: readonly ConsoleSettlementRecord[] = [
  {
    sweepBatchId: 'proof-e2e-settlement-2',
    dataSource: 'HISTORICAL_TESTNET_EVIDENCE',
    vaultId: null,
    vaultContractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    sacContractId: TESTNET_NATIVE_XLM_SAC,
    assetLabel: 'XLM (Testnet Native SAC)',
    destinationAddress: null,
    expectedNonce: '1',
    sweepId: null,
    amountStroops: '150000000',
    isRescue: false,
    state: 'CONFIRMED',
    txHash: '33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b',
    stellarExpertUrl: stellarExpertTxUrl(
      '33a350a3f9d7d1b42423f7d4d3fff9eda41524f26b995224cbf9e5f5dcd9123b',
    ),
    confirmedLedger: '6373197',
    feeStroops: null,
    errorCode: null,
    createdAt: null,
    updatedAt: null,
    deposits: [{ depositId: 'proof-e2e-deposit-2', amountStroops: '150000000' }],
    attempts: [],
    note: 'Settlement Batch #2 (15 XLM) confirmed after Settler process stop/restart recovery with zero duplicate batches.',
  },
  {
    sweepBatchId: 'proof-e2e-settlement-1',
    dataSource: 'HISTORICAL_TESTNET_EVIDENCE',
    vaultId: null,
    vaultContractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    sacContractId: TESTNET_NATIVE_XLM_SAC,
    assetLabel: 'XLM (Testnet Native SAC)',
    destinationAddress: null,
    expectedNonce: '0',
    sweepId: null,
    amountStroops: '250000000',
    isRescue: false,
    state: 'CONFIRMED',
    txHash: '1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83',
    stellarExpertUrl: stellarExpertTxUrl(
      '1bf28863a1552aa1d9a32154c7697787e5834c4f57cb4554bb00cfac66749c83',
    ),
    confirmedLedger: '6373193',
    feeStroops: null,
    errorCode: null,
    createdAt: null,
    updatedAt: null,
    deposits: [{ depositId: 'proof-e2e-deposit-1', amountStroops: '250000000' }],
    attempts: [],
    note: 'Settlement Batch #1 (25 XLM) authorized via Sweeper signer; left the 5 XLM quarantined bare deposit untouched in vault.',
  },
];

export const PROOF_HISTORICAL_DEPLOYMENTS = [
  {
    label: 'Primary Clean-Clone E2E WFlowVault',
    contractId: PRIMARY_PROOF_VAULT_CONTRACT_ID,
    stellarExpertUrl: stellarExpertContractUrl(PRIMARY_PROOF_VAULT_CONTRACT_ID),
    note: 'Primary 6-transaction clean-clone E2E demonstration verified by npm run verify:testnet.',
  },
  {
    label: 'Earlier E2E Settlement WFlowVault',
    contractId: 'CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W',
    stellarExpertUrl: stellarExpertContractUrl(
      'CBY4SRMJIDYBQT52DPHST4IKSJQIUBB2KY4YLHWEGJN4HC2BUOBEEV3W',
    ),
    note: 'Earlier E2E Testnet deployment recorded in README.md (same pinned WFlowVault v1 Wasm).',
  },
  {
    label: 'Keeper Out-of-Band Rescue Detection Vault',
    contractId: 'CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6',
    stellarExpertUrl: stellarExpertContractUrl(
      'CC5ZK7DIJZ6GNPKYREFV4PXEU5RONCF54OILOPJARNT33VAHEW6L7ST6',
    ),
    note: 'Historical Keeper rescue-detection Testnet deployment recorded in README.md (same pinned Wasm).',
  },
] as const;

export const PROOF_SECURITY_BOUNDARIES = [
  {
    component: 'contracts/wflow-vault',
    role: 'Immutable Soroban custody contract (v1, no upgrade entrypoint)',
    signingAuthority: 'On-chain role enforcement (Admin, Sweeper, Pauser)',
    boundaryNote: 'Enforces allowlists, fixed-window limits, monotonic SweepNonce, and UsedSweepId replay protection.',
  },
  {
    component: 'apps/indexer',
    role: 'Read-only Stellar RPC event ingestion, attribution, and quarantine',
    signingAuthority: 'None (zero signing keys enforced at boot)',
    boundaryNote: 'Bare or unattributed transfers are quarantined fail-closed and never queued for sweep.',
  },
  {
    component: 'apps/settler',
    role: 'Recovery-first settlement worker',
    signingAuthority: 'Sweeper role only (Admin and Pauser keys forbidden)',
    boundaryNote: 'Independently validates raw XDR envelopes before signing; rejects archival restoration preambles.',
  },
  {
    component: 'apps/keeper',
    role: 'Read-only safety monitor and reconciliation service',
    signingAuthority: 'None (strictly read-only on-chain)',
    boundaryNote:
      'Controls off-chain PostgreSQL operational halts and audited resume records only. Cannot invoke on-chain pause(), unpause(), rescue_token(), or TTL bumps.',
  },
  {
    component: 'apps/control-plane',
    role: 'Tenant-isolated REST API',
    signingAuthority: 'None (zero Stellar signing keys enforced at boot)',
    boundaryNote: 'Peppered HMAC-SHA256 Bearer keys, strict tenant isolation, process-local rate limits.',
  },
  {
    component: 'apps/ops-console',
    role: 'Read-only Operations Console BFF',
    signingAuthority: 'None (GET/HEAD only; zero signing keys or direct DB credentials)',
    boundaryNote: 'Never signs, broadcasts, sweeps, pauses, rescues, or mutates state.',
  },
] as const;
