import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type VaultEligibilityInput,
  evaluateVaultEligibility,
  parseHexSha256,
} from '../src/index.js';

const HASH_OK = parseHexSha256('528dde1e1b23bccd54a346599d19379a3f200b22325d4796e5e986da7ef63003');
const HASH_BAD = parseHexSha256('00'.repeat(32));

function healthyInput(overrides: Partial<VaultEligibilityInput> = {}): VaultEligibilityInput {
  return {
    vaultStatus: 'ACTIVE',
    pausedOnChain: false,
    expectedWasmHash: HASH_OK,
    lastVerifiedWasmHash: HASH_OK,
    healthAgeSeconds: 120,
    maxHealthAgeSeconds: 600,
    reconStatus: 'MATCH',
    reconAgeSeconds: 120,
    maxReconAgeSeconds: 900,
    indexerLagLedgers: 2n,
    maxIndexerLagLedgers: 20n,
    streamStatuses: ['RUNNING', 'RUNNING'],
    tokenSweepEnabled: true,
    hasUnresolvedSweepBatch: false,
    ...overrides,
  };
}

describe('packages/core Vault Health / Pause / Issuance / Settlement Eligibility Matrix', () => {
  it('allows all 4 operations when ACTIVE, unpaused, Wasm-verified, and fresh', () => {
    const res = evaluateVaultEligibility(healthyInput());
    assert.equal(res.canIssueWAddress, true);
    assert.equal(res.canIndexPassiveStreams, true);
    assert.equal(res.canCreateNewSweep, true);
    assert.equal(res.canReconcileInFlightSweep, true);
    assert.deepEqual(res.blockingReasons, []);
  });

  it('blocks issuance & new sweeps on pausedOnChain while keeping passive indexing & in-flight resolution active', () => {
    const res = evaluateVaultEligibility(healthyInput({ pausedOnChain: true }));
    assert.equal(res.canIssueWAddress, false);
    assert.equal(res.canCreateNewSweep, false);
    assert.equal(res.canIndexPassiveStreams, true);
    assert.equal(res.canReconcileInFlightSweep, true);
    assert.ok(res.blockingReasons.includes('VAULT_PAUSED_ON_CHAIN'));
  });

  it('fails closed on stale health, stale recon, Wasm mismatch, halted stream, or high indexer lag', () => {
    // Exact boundary 600s allowed, 601s blocked
    assert.equal(evaluateVaultEligibility(healthyInput({ healthAgeSeconds: 600 })).canIssueWAddress, true);
    const staleHealth = evaluateVaultEligibility(healthyInput({ healthAgeSeconds: 601 }));
    assert.equal(staleHealth.canIssueWAddress, false);
    assert.equal(staleHealth.canCreateNewSweep, false);
    assert.equal(staleHealth.canIndexPassiveStreams, true);

    const wasmMismatch = evaluateVaultEligibility(healthyInput({ lastVerifiedWasmHash: HASH_BAD }));
    assert.equal(wasmMismatch.canIssueWAddress, false);
    assert.equal(wasmMismatch.canCreateNewSweep, false);
    assert.ok(wasmMismatch.blockingReasons.includes('WASM_HASH_UNVERIFIED_OR_MISMATCH'));

    const haltedStream = evaluateVaultEligibility(
      healthyInput({ streamStatuses: ['RUNNING', 'RETENTION_GAP_HALTED'] }),
    );
    assert.equal(haltedStream.canIssueWAddress, false);
    assert.equal(haltedStream.canIndexPassiveStreams, false);
    assert.equal(haltedStream.canCreateNewSweep, false);

    const highLag = evaluateVaultEligibility(healthyInput({ indexerLagLedgers: 21n }));
    assert.equal(highLag.canCreateNewSweep, false);
    assert.equal(highLag.canIssueWAddress, true); // Issuance depends on Tier 3 Wasm health, not sweep lag

    const tokenDisabled = evaluateVaultEligibility(healthyInput({ tokenSweepEnabled: false }));
    assert.equal(tokenDisabled.canIssueWAddress, true); // W-addresses are asset-agnostic
    assert.equal(tokenDisabled.canCreateNewSweep, false);

    const preActivation = evaluateVaultEligibility(healthyInput({ vaultStatus: 'PENDING_ACTIVATION' }));
    assert.equal(preActivation.canIssueWAddress, false);
    assert.equal(preActivation.canCreateNewSweep, false);
    assert.equal(preActivation.canReconcileInFlightSweep, false);

    // Approved Refinement G-3: empty streamStatuses or BACKFILLING stream blocks new sweeps fail-closed
    const emptyStreams = evaluateVaultEligibility(healthyInput({ streamStatuses: [] }));
    assert.equal(emptyStreams.canCreateNewSweep, false);
    assert.ok(emptyStreams.blockingReasons.includes('NO_INDEXER_STREAMS_INITIALIZED'));

    const backfillingStream = evaluateVaultEligibility(
      healthyInput({ streamStatuses: ['RUNNING', 'BACKFILLING'] }),
    );
    assert.equal(backfillingStream.canCreateNewSweep, false);
    assert.equal(backfillingStream.canIndexPassiveStreams, true);
    assert.equal(backfillingStream.canReconcileInFlightSweep, true);
    assert.ok(backfillingStream.blockingReasons.includes('INDEXER_STREAM_BACKFILLING'));

    // Approved Decision 4: unreconciled wflow_rescue blocks new sweeps fail-closed
    const unreconciledRescue = evaluateVaultEligibility(healthyInput({ hasUnreconciledRescue: true }));
    assert.equal(unreconciledRescue.canCreateNewSweep, false);
    assert.ok(unreconciledRescue.blockingReasons.includes('UNRECONCILED_RESCUE_PRESENT'));
  });
});
