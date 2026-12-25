# Sandbox Operator Runbook — Durable Execution & Recovery

Scope: `apps/demo-sandbox` Testnet judge demo only (PostgreSQL schema `sandbox_demo`). Not for production vaults. Never paste secrets, seeds, signed XDR, or `DATABASE_URL` into tickets or logs.

## 1. Inspect unresolved intents (read-only SQL)

```sql
SET search_path = sandbox_demo;
SELECT execution_id, job_id, scenario, request_id, state, tx_hash,
       created_ledger, max_ledger, error_code, updated_at
FROM sandbox_execution_intents
WHERE state IN ('INTENT_CREATED','SUBMISSION_PENDING','SUBMITTED','CONFIRMED','RECOVERY_REQUIRED')
ORDER BY created_at;
```

Also inspect blockers outside the intent table:

```sql
SELECT deposit_id, status, classification, sweep_batch_id, tx_hash FROM deposits
 WHERE status IN ('CONFIRMED','QUARANTINED','SWEEP_QUEUED');
SELECT sweep_batch_id, state, tx_hash FROM sweep_batches
 WHERE state IN ('PREPARING','SUBMITTING','SUBMITTED','RECONCILIATION_REQUIRED','FAILED_RETRYABLE','FAILED_TERMINAL');
SELECT status, halt_reason, paused_on_chain FROM vaults;
```

## 2. Conditions that permit a new deposit (all must hold)

- Vault `ACTIVE`, `halt_reason IS NULL`, `paused_on_chain = FALSE`.
- No deposit intent in `INTENT_CREATED`, `SUBMISSION_PENDING`, `SUBMITTED`, `CONFIRMED`, or `RECOVERY_REQUIRED`.
- No deposit in `CONFIRMED`, `QUARANTINED`, or `SWEEP_QUEUED`.
- No sweep batch in `PREPARING`, `SUBMITTING`, `SUBMITTED`, or `RECONCILIATION_REQUIRED`.
- Startup/pre-deposit recovery succeeded (the service refuses to listen otherwise).

## 3. Investigating `RECOVERY_REQUIRED`

1. Note `tx_hash`, `error_code`, `created_ledger`, `max_ledger`.
2. Look the hash up independently on Stellar Expert (Testnet) and Horizon (`/transactions/<hash>`) **and** Soroban RPC (`getTransaction`).
3. Outcomes:
   - Found `SUCCESS`: restart the service. Recovery promotes the intent to `CONFIRMED`, runs Indexer catch-up, and to `SETTLED` once the sweep batch is `CONFIRMED` and the deposit is `SWEPT`.
   - Found `FAILED`: restart; recovery marks it `FAILED (ONCHAIN_TX_FAILED)`.
   - Not found: do nothing until BOTH Horizon and RPC history cover `created_ledger` through `max_ledger` (see Horizon `GET /` `history_elder_ledger` / `history_latest_ledger`). Recovery only marks `FAILED (TX_EXPIRED_NOT_INCLUDED)` with that proof. A Horizon 404 alone proves nothing.
   - Providers disagree, or history is pruned/lagging: keep it blocked; escalate, do not override.

## 4. Confirmed-but-unsettled deposits

Intent `CONFIRMED` means the deposit is on-chain but settlement is not reconciled. Restart the service (Indexer catch-up runs first). If the sweep batch is still active, inspect it with the Settler's normal recovery workflow; do not start a second deposit. Any manual settlement recovery must be executed out-of-band by the sandbox operator using the dedicated sandbox Sweeper only after confirming no `SUBMITTED` sweep exists.

## 5. Quarantined deposits and failed/orphaned batches

- `QUARANTINED`: an unattributed/disabled/unknown-ID deposit needing a human decision. Resolve via the existing audited core resolution flow; the demo stays blocked until it is resolved.
- `SWEEP_QUEUED`, or `CONFIRMED` deposits referencing `FAILED_RETRYABLE` / `FAILED_TERMINAL` batches: resolve through the Settler's reconciliation flow; the demo stays blocked.

## 6. Never do these manually

- Never edit `sandbox_execution_intents` state with `UPDATE` to "unstick" a demo, and never delete rows (it destroys request-ID replay protection).
- Never rebroadcast, re-sign, or "retry" a stored/ambiguous transaction; never create a replacement deposit while an earlier one is unresolved.
- Never clear `halt_reason` or `paused_on_chain` by SQL.
- Never use Admin or Pauser keys in the hosted runtime; never log signing keys or signed XDR.
- Never run two instances against the same database (the per-vault advisory lock will reject the second; do not bypass it).

## 7. Verifying recovery without secrets

- Restart the service and read the log line `Sandbox startup intent recovery complete` (`blockedNewDeposits` must be `false` before judging).
- Re-run the SQL in section 1; it must return zero rows.
- `GET /healthz` and `GET /api/proof` expose only public state. If startup fails with `VAULT_LOCK_CONTENDED`, another live instance or recovery holds the lock — stop it first.
