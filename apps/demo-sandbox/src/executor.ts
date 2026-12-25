import type {
  AccountAddress,
  ContractId,
  HexSha256,
  LedgerSeq,
  U64,
} from '../../../packages/core/src/index.js';
import { redactSecretsFromString } from './config.js';
import type { SandboxExecutionGuard } from './guard.js';
import type { RestrictedSandboxSigner } from './signer.js';

export interface SandboxVaultStateSnapshot {
  readonly vaultBalanceStroops: bigint;
  readonly sweepNonce: U64;
  readonly latestLedger: LedgerSeq;
}

export type SubmittedTxSendResult =
  | { readonly status: 'PENDING'; readonly hash: HexSha256 }
  | { readonly status: 'DUPLICATE'; readonly hash: HexSha256 }
  | { readonly status: 'ERROR'; readonly errorDetail: string };

export type ObservedTxFinalStatus =
  | { readonly status: 'NOT_FOUND' }
  | { readonly status: 'SUCCESS'; readonly ledger: number }
  | {
      readonly status: 'FAILED';
      readonly ledger: number;
      readonly diagnosticSummary: string;
    };

export interface SandboxStellarClient {
  getAccount(publicKey: AccountAddress): Promise<{
    accountId(): string;
    sequenceNumber(): string;
    incrementSequenceNumber(): void;
  }>;
  getVaultStateSnapshot(vaultContractId: ContractId, sacContractId: ContractId): Promise<SandboxVaultStateSnapshot>;
  sendSignedTransaction(signedTransactionXdr: string): Promise<SubmittedTxSendResult>;
  getTransactionStatus(txHash: HexSha256): Promise<ObservedTxFinalStatus>;
}

export interface NegativeUnauthorizedSweepResult {
  readonly scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP';
  readonly vaultContractId: ContractId;
  readonly unauthorizedCaller: AccountAddress;
  readonly txHash: HexSha256;
  readonly onChainStatus: 'FAILED';
  readonly ledger: number;
  readonly expectedRefusalVerified: true;
  readonly diagnosticSummary: string;
  readonly vaultBalanceBeforeStroops: string;
  readonly vaultBalanceAfterStroops: string;
  readonly balanceUnchanged: true;
  readonly sweepNonceBefore: string;
  readonly sweepNonceAfter: string;
  readonly nonceUnchanged: true;
  readonly feeNote: string;
  readonly stellarExpertTxUrl: string;
}

export class SandboxExecutionError extends Error {
  readonly code: string;
  readonly txHash: HexSha256 | undefined;

  constructor(code: string, message: string, txHash?: HexSha256) {
    super(`[SANDBOX_EXEC:${code}] ${message}`);
    this.name = 'SandboxExecutionError';
    this.code = code;
    this.txHash = txHash;
  }
}

const DEFAULT_SLEEP = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const FAILED_TX_FEE_NOTE =
  'A failed submitted transaction on Stellar Testnet still consumes a small Testnet XLM network fee from the unprivileged sandbox depositor account; zero vault funds were transferred and zero contract state was modified.';

export async function executeNegativeUnauthorizedSweep(params: {
  readonly signer: RestrictedSandboxSigner;
  readonly guard: SandboxExecutionGuard;
  readonly client: SandboxStellarClient;
  readonly clientIp: string;
  readonly requestId?: string;
  readonly knownSecretsForRedaction?: readonly string[];
  readonly sleepFn?: (ms: number) => Promise<void>;
}): Promise<{ readonly replayed: boolean; readonly result: NegativeUnauthorizedSweepResult }> {
  const sleep = params.sleepFn ?? DEFAULT_SLEEP;
  const knownSecrets = params.knownSecretsForRedaction ?? [];
  const cfg = params.signer.config;

  return params.guard.runGuarded(
    {
      clientIp: params.clientIp,
      ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
      amountStroops: 0n, // No vault funds moved; bounded by IP, global, concurrency, cooldown, and kill switch
    },
    async () => {
      try {
        const beforeState = await params.client.getVaultStateSnapshot(
          cfg.vaultContractId,
          cfg.xlmSacContractId,
        );
        const depositorAccount = await params.client.getAccount(cfg.depositorPublicKey);

        const built = params.signer.buildAndSignNegativeUnauthorizedSweep({
          depositorAccount,
          currentLedger: beforeState.latestLedger,
          observedSweepNonce: beforeState.sweepNonce,
          requestTag: params.requestId ?? `${beforeState.latestLedger.toString(10)}-${Date.now()}`,
        });

        const sendRes = await params.client.sendSignedTransaction(built.signedTransactionXdr);
        if (sendRes.status === 'ERROR') {
          throw new SandboxExecutionError(
            'SEND_REJECTED',
            redactSecretsFromString(sendRes.errorDetail, knownSecrets),
            built.txHash,
          );
        }

        let finalized: ObservedTxFinalStatus = { status: 'NOT_FOUND' };
        for (let poll = 0; poll < cfg.maxConfirmationPolls; poll += 1) {
          finalized = await params.client.getTransactionStatus(built.txHash);
          if (finalized.status !== 'NOT_FOUND') {
            break;
          }
          await sleep(cfg.confirmationPollIntervalMs);
        }

        if (finalized.status === 'NOT_FOUND') {
          throw new SandboxExecutionError(
            'CONFIRMATION_TIMEOUT',
            `Negative-test transaction ${built.txHash} did not finalize within ${cfg.maxConfirmationPolls} polls`,
            built.txHash,
          );
        }

        if (finalized.status === 'SUCCESS') {
          throw new SandboxExecutionError(
            'UNEXPECTED_AUTH_BYPASS',
            `SECURITY FAILURE: unauthorized sweep unexpectedly succeeded on-chain (${built.txHash})`,
            built.txHash,
          );
        }

        const afterState = await params.client.getVaultStateSnapshot(
          cfg.vaultContractId,
          cfg.xlmSacContractId,
        );

        if (afterState.vaultBalanceStroops !== beforeState.vaultBalanceStroops) {
          throw new SandboxExecutionError(
            'UNEXPECTED_BALANCE_CHANGE',
            `Vault balance changed during negative test (${beforeState.vaultBalanceStroops} -> ${afterState.vaultBalanceStroops})`,
            built.txHash,
          );
        }
        if (afterState.sweepNonce !== beforeState.sweepNonce) {
          throw new SandboxExecutionError(
            'UNEXPECTED_NONCE_CHANGE',
            `SweepNonce changed during negative test (${beforeState.sweepNonce} -> ${afterState.sweepNonce})`,
            built.txHash,
          );
        }

        const redactedDiagnostic = redactSecretsFromString(
          finalized.diagnosticSummary,
          knownSecrets,
        );

        return {
          scenario: 'NEGATIVE_UNAUTHORIZED_SWEEP',
          vaultContractId: cfg.vaultContractId,
          unauthorizedCaller: cfg.depositorPublicKey,
          txHash: built.txHash,
          onChainStatus: 'FAILED',
          ledger: finalized.ledger,
          expectedRefusalVerified: true,
          diagnosticSummary: redactedDiagnostic,
          vaultBalanceBeforeStroops: beforeState.vaultBalanceStroops.toString(10),
          vaultBalanceAfterStroops: afterState.vaultBalanceStroops.toString(10),
          balanceUnchanged: true,
          sweepNonceBefore: beforeState.sweepNonce.toString(10),
          sweepNonceAfter: afterState.sweepNonce.toString(10),
          nonceUnchanged: true,
          feeNote: FAILED_TX_FEE_NOTE,
          stellarExpertTxUrl: `https://stellar.expert/explorer/testnet/tx/${built.txHash}`,
        };
      } catch (err) {
        if (err instanceof SandboxExecutionError) {
          throw err;
        }
        const safeMsg = redactSecretsFromString(
          err instanceof Error ? err.message : String(err),
          knownSecrets,
        );
        throw new SandboxExecutionError('UNEXPECTED_EXECUTION_ERROR', safeMsg);
      }
    },
  );
}
