
import {
  APPROVED_PINNED_WASM_SHA256,
    APPROVED_SANDBOX_TREASURY_ADDRESS,
    APPROVED_SANDBOX_VAULT_CONTRACT_ID,
    APPROVED_TESTNET_XLM_SAC_CONTRACT_ID,
} from './config.js';

export interface HistoricalTxRecord {
  readonly label: string;
  readonly ledger: number;
  readonly txHash: string;
  readonly status: 'SUCCESS' | 'FAILED';
  readonly feeChargedStroops?: string;
  readonly stellarExpertUrl: string;
}

export interface HistoricalTestnetEvidenceSnapshot {
  readonly evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE';
  readonly network: 'Stellar Testnet';
  readonly networkPassphrase: 'Test SDF Network ; September 2015';
  readonly vault: {
    readonly contractId: string;
    readonly stellarExpertUrl: string;
    readonly pinnedWasmSha256: string;
    readonly pinnedWasmSizeBytes: number;
    readonly wAddress: string;
    readonly muxedId: string;
    readonly xlmSacContractId: string;
    readonly treasuryAddress: string;
    readonly maxSingleSweepStroops: string;
    readonly windowLedgers: number;
    readonly windowLimitStroops: string;
  };
  readonly task1DeploymentTransactions: readonly HistoricalTxRecord[];
  readonly task3DepositAndSettlement: {
    readonly depositTx: HistoricalTxRecord;
    readonly settlementTx: HistoricalTxRecord;
    readonly attributionRecord: {
      readonly depositId: string;
      readonly eventId: string;
      readonly ledger: string;
      readonly toMuxedId: string;
      readonly amountStroops: string;
      readonly classification: 'ATTRIBUTED';
      readonly status: 'SWEPT';
      readonly sweepBatchId: string;
    };
    readonly settlementRecord: {
      readonly sweepBatchId: string;
      readonly sweepId: string;
      readonly expectedNonce: string;
      readonly amountStroops: string;
      readonly destinationAddress: string;
      readonly state: 'CONFIRMED';
      readonly confirmedLedger: string;
      readonly vaultEventId: string;
      readonly sweepNonceBefore: string;
      readonly sweepNonceAfter: string;
      readonly vaultBalanceAfterStroops: string;
      readonly treasuryDeltaStroops: string;
    };
    readonly keeperReconciliation: {
      readonly runId: string;
      readonly status: 'MATCH';
      readonly expectedBalanceStroops: string;
      readonly onChainBalanceStroops: string;
      readonly deltaStroops: string;
      readonly totalSweptMatch: true;
      readonly overallHealth: 'HEALTHY';
      readonly onChainWasmHash: string;
    };
  };
  readonly task4NegativeAuthorizationTest: {
    readonly transaction: HistoricalTxRecord;
    readonly unauthorizedCaller: string;
    readonly txResultSummary: string;
    readonly sorobanErrorCode: string;
    readonly diagnosticHighlights: readonly string[];
    readonly writeEntryMetric: number;
    readonly ledgerWriteByteMetric: number;
    readonly emitEventMetric: number;
    readonly vaultBalanceBeforeStroops: string;
    readonly vaultBalanceAfterStroops: string;
    readonly sweepNonceBefore: string;
    readonly sweepNonceAfter: string;
    readonly treasuryTransferOccurred: false;
    readonly feeDisclosure: string;
  };
  readonly separateCleanCloneBaseline: {
    readonly contractId: string;
    readonly stellarExpertUrl: string;
    readonly note: string;
  };
}

function txLink(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

/**
 * Immutable historical Testnet evidence verified during Tasks 1, 3, and 4.
 * Strictly separated from any newly generated live demo executions.
 */
export const HISTORICAL_TESTNET_EVIDENCE: HistoricalTestnetEvidenceSnapshot = {
  evidenceClass: 'HISTORICAL_TESTNET_EVIDENCE',
  network: 'Stellar Testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  vault: {
    contractId: APPROVED_SANDBOX_VAULT_CONTRACT_ID,
    stellarExpertUrl: `https://stellar.expert/explorer/testnet/contract/${APPROVED_SANDBOX_VAULT_CONTRACT_ID}`,
    pinnedWasmSha256: APPROVED_PINNED_WASM_SHA256,
    pinnedWasmSizeBytes: 16_524,
    wAddress: 'WB6EUZCDT6W3WUD7ELVFMD2I5NPNKGEWVA7YV7IYGG4V5IFTY66YQABAAAAAAAAAB567O',
    muxedId: '9007199254741007',
    xlmSacContractId: APPROVED_TESTNET_XLM_SAC_CONTRACT_ID,
    treasuryAddress: APPROVED_SANDBOX_TREASURY_ADDRESS,
    maxSingleSweepStroops: '50000000',
    windowLedgers: 17_280,
    windowLimitStroops: '2000000000',
  },
  task1DeploymentTransactions: [
    {
      label: 'Deploy WFlowVault v1 (pinned Wasm)',
      ledger: 6390576,
      txHash: '4274035cda888decc5b4ec0a9f0df5f49e393a16f5b62d9e5d734d4eb843f187',
      status: 'SUCCESS',
      stellarExpertUrl: txLink('4274035cda888decc5b4ec0a9f0df5f49e393a16f5b62d9e5d734d4eb843f187'),
    },
    {
      label: 'Configure XLM SAC token limits (set_token_config)',
      ledger: 6390577,
      txHash: '8cc3489d407cc454a8e4d83ba4ed70dc8a875731342bcbfd40789f946e5f16ce',
      status: 'SUCCESS',
      stellarExpertUrl: txLink('8cc3489d407cc454a8e4d83ba4ed70dc8a875731342bcbfd40789f946e5f16ce'),
    },
    {
      label: 'Allowlist sandbox treasury (set_destination)',
      ledger: 6390578,
      txHash: 'b66fa85fecb1af27883ba72111e544d2f9756e7ec89525125bfef218e9b0b051',
      status: 'SUCCESS',
      stellarExpertUrl: txLink('b66fa85fecb1af27883ba72111e544d2f9756e7ec89525125bfef218e9b0b051'),
    },
    {
      label: 'Extend instance TTL (bump_instance)',
      ledger: 6390579,
      txHash: 'bcd4993308949c36f36fafe44d9b5f2246a567fff1889d13c2a7b9a93ec4fed1',
      status: 'SUCCESS',
      stellarExpertUrl: txLink('bcd4993308949c36f36fafe44d9b5f2246a567fff1889d13c2a7b9a93ec4fed1'),
    },
  ],
  task3DepositAndSettlement: {
    depositTx: {
      label: 'CAP-84 W-Address Deposit (1 XLM, Memo.none())',
      ledger: 6390738,
      txHash: '0c848ef7dc61ec2674e07ff45160a8f3c47d6a49578fb2fd3673e64f6d9e9b3b',
      status: 'SUCCESS',
      feeChargedStroops: '467973',
      stellarExpertUrl: txLink('0c848ef7dc61ec2674e07ff45160a8f3c47d6a49578fb2fd3673e64f6d9e9b3b'),
    },
    settlementTx: {
      label: 'Authorized Sweeper Settlement (WFlowVault::sweep, 1 XLM)',
      ledger: 6390803,
      txHash: 'a464a9faf5831d77ad2320b1dac3e2b103751c31f9805fdbdb50b356ce61d20f',
      status: 'SUCCESS',
      feeChargedStroops: '8506370',
      stellarExpertUrl: txLink('a464a9faf5831d77ad2320b1dac3e2b103751c31f9805fdbdb50b356ce61d20f'),
    },
    attributionRecord: {
      depositId: 'cce9380c-e35b-5d6d-9c8f-3605b0f70a8f',
      eventId: '0027448010707419136-0000000000',
      ledger: '6390738',
      toMuxedId: '9007199254741007',
      amountStroops: '10000000',
      classification: 'ATTRIBUTED',
      status: 'SWEPT',
      sweepBatchId: '6998aa18-2e4d-4295-873d-16f69bec9b17',
    },
    settlementRecord: {
      sweepBatchId: '6998aa18-2e4d-4295-873d-16f69bec9b17',
      sweepId: 'f8f1753e412945a610bf88b06294e6b7969f184cf76047a59f330d9b7c636785',
      expectedNonce: '0',
      amountStroops: '10000000',
      destinationAddress: APPROVED_SANDBOX_TREASURY_ADDRESS,
      state: 'CONFIRMED',
      confirmedLedger: '6390803',
      vaultEventId: '0027448289880305664-0000000001',
      sweepNonceBefore: '0',
      sweepNonceAfter: '1',
      vaultBalanceAfterStroops: '0',
      treasuryDeltaStroops: '10000000',
    },
    keeperReconciliation: {
      runId: '0f217069-2b47-4fa6-be6d-6b2cccb6f2e3',
      status: 'MATCH',
      expectedBalanceStroops: '0',
      onChainBalanceStroops: '0',
      deltaStroops: '0',
      totalSweptMatch: true,
      overallHealth: 'HEALTHY',
      onChainWasmHash: APPROVED_PINNED_WASM_SHA256,
    },
  },
  task4NegativeAuthorizationTest: {
    transaction: {
      label: 'Unauthorized WFlowVault::sweep by Unprivileged Depositor',
      ledger: 6390897,
      txHash: '1c6eb56143a902f62b79d2efbeda0cd8359ef43305babc22442028a461aab853',
      status: 'FAILED',
      feeChargedStroops: '9750',
      stellarExpertUrl: txLink('1c6eb56143a902f62b79d2efbeda0cd8359ef43305babc22442028a461aab853'),
    },
    unauthorizedCaller: 'GCQTCQWSEH6NQTIHJXVB3WBGWUIUXYVM6Z5X2WEITI34YKQT4WMLVPBE',
    txResultSummary: 'txFailed -> invokeHostFunction:invokeHostFunctionTrapped',
    sorobanErrorCode: 'Error(Auth, InvalidAction) [sceAuth / scecInvalidAction]',
    diagnosticHighlights: [
      'Unauthorized function call for address GAEIT3SNUI3KIFOEAWFZONLYZRFBGWJZ5SQSK5YY4EKXQMHOERRYTQYK (authorized Sweeper)',
      'escalating error to VM trap from failed host function call: require_auth',
      'VM call trapped with HostError on sweep: sceAuth / scecInvalidAction',
    ],
    writeEntryMetric: 0,
    ledgerWriteByteMetric: 0,
    emitEventMetric: 0,
    vaultBalanceBeforeStroops: '0',
    vaultBalanceAfterStroops: '0',
    sweepNonceBefore: '1',
    sweepNonceAfter: '1',
    treasuryTransferOccurred: false,
    feeDisclosure:
      'Failed submitted Testnet transaction consumed 9,750 stroops (0.000975 XLM) network fee from the unprivileged sandbox depositor account; zero vault funds moved and zero contract storage entries were written.',
  },
  separateCleanCloneBaseline: {
    contractId: 'CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY',
    stellarExpertUrl:
      'https://stellar.expert/explorer/testnet/contract/CAZLB4LGZV6AA27DI5JVMZUULLGY5ZA5NVYSD4EPERKNEPL2NXABUYOY',
    note: 'Separate historical clean-clone E2E vault documented in README.md and JUDGES.md (same pinned WFlowVault v1 Wasm).',
  },
};
