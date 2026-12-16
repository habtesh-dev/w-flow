#![no_std]

mod storage;
mod types;

use soroban_sdk::{contract, contractimpl, token, Address, BytesN, Env};

pub use crate::types::{
    PauseEvent, RescueEvent, SweepEvent, SweepRecord, TokenConfig, VaultError, VaultInfo,
    MAX_ALLOWED_DESTINATIONS, MAX_ALLOWED_TOKENS, PROTOCOL_TAG, VERSION,
};

#[contract]
pub struct WFlowVault;

#[contractimpl]
impl WFlowVault {
    /// Atomic deployment-time initialization. Strictly immutable v1 (no upgrade entrypoint).
    /// Rejects using this vault contract's own address as any governance/operator role.
    pub fn __constructor(
        env: Env,
        admin: Address,
        sweeper: Address,
        pauser: Address,
    ) -> Result<(), VaultError> {
        let vault_addr = env.current_contract_address();
        if admin == vault_addr || sweeper == vault_addr || pauser == vault_addr {
            return Err(VaultError::SelfRoleNotAllowed);
        }
        storage::set_admin(&env, &admin);
        storage::set_sweeper(&env, &sweeper);
        storage::set_pauser(&env, &pauser);
        storage::set_paused(&env, false);
        storage::set_sweep_nonce(&env, 0);
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    /// Permissionless TTL extension so monitoring keepers can maintain vault instance liveness.
    pub fn bump_instance(env: Env) {
        storage::extend_instance_ttl(&env);
    }

    /// Permissionless TTL extension for persistent per-token accounting entries
    /// (`TotalSwept`, `TotalRescued`) so idle tokens do not fall into archival.
    pub fn bump_token_accounting(env: Env, token: Address) {
        storage::extend_instance_ttl(&env);
        storage::extend_token_accounting_ttl(&env, &token);
    }

    /// Permissionless TTL extension for a persistent `UsedSweepId` audit record.
    /// Returns `true` if the record existed and was extended, `false` otherwise.
    pub fn bump_sweep_record(env: Env, sweep_id: BytesN<32>) -> bool {
        storage::extend_instance_ttl(&env);
        storage::extend_sweep_record_ttl(&env, &sweep_id)
    }

    /// Supplementary configuration snapshot.
    /// Primary contract identity proof is ALWAYS the exact Wasm hash via getLedgerEntries.
    pub fn vault_info(env: Env) -> Result<VaultInfo, VaultError> {
        Ok(VaultInfo {
            protocol_tag: PROTOCOL_TAG,
            version: VERSION,
            network_id: env.ledger().network_id(),
            admin: storage::get_admin(&env)?,
            pending_admin: storage::get_pending_admin(&env),
            sweeper: storage::get_sweeper(&env)?,
            pauser: storage::get_pauser(&env)?,
            paused: storage::is_paused(&env),
            sweep_nonce: storage::get_sweep_nonce(&env),
            token_count: storage::get_token_count(&env),
            destination_count: storage::get_destination_count(&env),
            max_allowed_tokens: MAX_ALLOWED_TOKENS,
            max_allowed_destinations: MAX_ALLOWED_DESTINATIONS,
        })
    }

    // --- Role & Governance Controls ---

    pub fn set_sweeper(env: Env, new_sweeper: Address) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        if new_sweeper == env.current_contract_address() {
            return Err(VaultError::SelfRoleNotAllowed);
        }
        storage::set_sweeper(&env, &new_sweeper);
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_pauser(env: Env, new_pauser: Address) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        if new_pauser == env.current_contract_address() {
            return Err(VaultError::SelfRoleNotAllowed);
        }
        storage::set_pauser(&env, &new_pauser);
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        if new_admin == env.current_contract_address() {
            return Err(VaultError::SelfRoleNotAllowed);
        }
        storage::set_pending_admin(&env, Some(&new_admin));
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn accept_admin(env: Env) -> Result<(), VaultError> {
        let pending = storage::get_pending_admin(&env).ok_or(VaultError::NoPendingAdmin)?;
        pending.require_auth();
        storage::set_admin(&env, &pending);
        storage::set_pending_admin(&env, None);
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_token_config(
        env: Env,
        token: Address,
        config: TokenConfig,
    ) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        if token == env.current_contract_address() {
            return Err(VaultError::InvalidConfig);
        }
        storage::upsert_token_config(&env, &token, &config)?;
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn remove_token(env: Env, token: Address) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        storage::remove_token_config(&env, &token);
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn set_destination(
        env: Env,
        destination: Address,
        allowed: bool,
    ) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        storage::set_destination_allowed(&env, &destination, allowed)?;
        storage::extend_instance_ttl(&env);
        Ok(())
    }

    pub fn pause(env: Env, caller: Address) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        let pauser = storage::get_pauser(&env)?;
        if caller != pauser && caller != admin {
            return Err(VaultError::Unauthorized);
        }
        caller.require_auth();
        storage::set_paused(&env, true);
        storage::extend_instance_ttl(&env);
        PauseEvent {
            caller,
            paused: true,
            ledger: env.ledger().sequence(),
        }
        .publish(&env);
        Ok(())
    }

    pub fn unpause(env: Env) -> Result<(), VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();
        storage::set_paused(&env, false);
        storage::extend_instance_ttl(&env);
        PauseEvent {
            caller: admin,
            paused: false,
            ledger: env.ledger().sequence(),
        }
        .publish(&env);
        Ok(())
    }

    // --- Authorized Treasury Sweeps & Emergency Recovery ---

    /// Authorized treasury sweep from this vault's pooled SAC balance to an allowlisted treasury.
    /// Enforces monotonic instance-stored `expected_nonce`, persistent `sweep_id` uniqueness,
    /// token/destination allowlists, per-sweep max, and fixed ledger window limit.
    pub fn sweep(
        env: Env,
        expected_nonce: u64,
        sweep_id: BytesN<32>,
        token: Address,
        destination: Address,
        amount: i128,
    ) -> Result<u64, VaultError> {
        if storage::is_paused(&env) {
            return Err(VaultError::VaultPaused);
        }

        let sweeper = storage::get_sweeper(&env)?;
        sweeper.require_auth();

        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let vault_addr = env.current_contract_address();
        if destination == vault_addr {
            return Err(VaultError::SelfDestinationNotAllowed);
        }
        if !storage::is_destination_allowed(&env, &destination) {
            return Err(VaultError::DestinationNotAllowed);
        }

        let cfg = storage::get_token_config(&env, &token).ok_or(VaultError::TokenNotAllowed)?;
        if !cfg.enabled {
            return Err(VaultError::TokenNotAllowed);
        }
        if amount > cfg.max_single_sweep {
            return Err(VaultError::ExceedsSingleSweepLimit);
        }

        // Fixed discrete ledger window (`ledger_seq / window_ledgers`), NOT a sliding wall-clock.
        let ledger_seq = env.ledger().sequence();
        let window_bucket = (ledger_seq as u64) / (cfg.window_ledgers as u64);
        let prev_spent = storage::get_window_spent(&env, &token, window_bucket);
        let next_spent = prev_spent
            .checked_add(amount)
            .ok_or(VaultError::ArithmeticOverflow)?;
        if next_spent > cfg.window_limit {
            return Err(VaultError::ExceedsWindowLimit);
        }

        // Durable replay protection: monotonic instance nonce + persistent sweep_id record.
        let current_nonce = storage::get_sweep_nonce(&env);
        if expected_nonce != current_nonce {
            return Err(VaultError::InvalidNonce);
        }
        if storage::has_sweep_id(&env, &sweep_id) {
            return Err(VaultError::SweepIdAlreadyUsed);
        }

        let token_client = token::Client::new(&env, &token);
        if token_client.balance(&vault_addr) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        // Effects before external interaction
        let next_nonce = current_nonce
            .checked_add(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        storage::set_sweep_nonce(&env, next_nonce);
        storage::set_window_spent(&env, &token, window_bucket, next_spent);
        storage::add_total_swept(&env, &token, amount)?;
        storage::set_sweep_record(
            &env,
            &sweep_id,
            &SweepRecord {
                nonce: current_nonce,
                ledger: ledger_seq,
                token: token.clone(),
                destination: destination.clone(),
                amount,
                is_rescue: false,
            },
        );
        storage::extend_instance_ttl(&env);

        // External SAC transfer authorized natively by this executing vault contract
        token_client.transfer(&vault_addr, &destination, &amount);

        SweepEvent {
            token,
            destination,
            sweep_id,
            amount,
            nonce: current_nonce,
            ledger: ledger_seq,
        }
        .publish(&env);

        Ok(current_nonce)
    }

    /// Admin-only emergency recovery (works even while paused, and for non-allowlisted tokens).
    /// Still strictly restricted to allowlisted treasury destinations and monotonic nonce + sweep_id.
    pub fn rescue_token(
        env: Env,
        expected_nonce: u64,
        sweep_id: BytesN<32>,
        token: Address,
        destination: Address,
        amount: i128,
    ) -> Result<u64, VaultError> {
        let admin = storage::get_admin(&env)?;
        admin.require_auth();

        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let vault_addr = env.current_contract_address();
        if token == vault_addr {
            return Err(VaultError::InvalidConfig);
        }
        if destination == vault_addr {
            return Err(VaultError::SelfDestinationNotAllowed);
        }
        if !storage::is_destination_allowed(&env, &destination) {
            return Err(VaultError::DestinationNotAllowed);
        }

        let current_nonce = storage::get_sweep_nonce(&env);
        if expected_nonce != current_nonce {
            return Err(VaultError::InvalidNonce);
        }
        if storage::has_sweep_id(&env, &sweep_id) {
            return Err(VaultError::SweepIdAlreadyUsed);
        }

        let token_client = token::Client::new(&env, &token);
        if token_client.balance(&vault_addr) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        let ledger_seq = env.ledger().sequence();
        let next_nonce = current_nonce
            .checked_add(1)
            .ok_or(VaultError::ArithmeticOverflow)?;
        storage::set_sweep_nonce(&env, next_nonce);
        storage::add_total_rescued(&env, &token, amount)?;
        storage::set_sweep_record(
            &env,
            &sweep_id,
            &SweepRecord {
                nonce: current_nonce,
                ledger: ledger_seq,
                token: token.clone(),
                destination: destination.clone(),
                amount,
                is_rescue: true,
            },
        );
        storage::extend_instance_ttl(&env);

        token_client.transfer(&vault_addr, &destination, &amount);

        RescueEvent {
            token,
            destination,
            sweep_id,
            amount,
            nonce: current_nonce,
            ledger: ledger_seq,
        }
        .publish(&env);

        Ok(current_nonce)
    }

    // --- Read-Only Queries ---

    pub fn vault_balance(env: Env, token: Address) -> i128 {
        let token_client = token::Client::new(&env, &token);
        token_client.balance(&env.current_contract_address())
    }

    pub fn sweep_nonce(env: Env) -> u64 {
        storage::get_sweep_nonce(&env)
    }

    pub fn token_config(env: Env, token: Address) -> Option<TokenConfig> {
        storage::get_token_config(&env, &token)
    }

    pub fn is_destination_allowed(env: Env, destination: Address) -> bool {
        storage::is_destination_allowed(&env, &destination)
    }

    pub fn window_spent(env: Env, token: Address, window_bucket: u64) -> i128 {
        storage::get_window_spent(&env, &token, window_bucket)
    }

    pub fn total_swept(env: Env, token: Address) -> i128 {
        storage::get_total_swept(&env, &token)
    }

    pub fn total_rescued(env: Env, token: Address) -> i128 {
        storage::get_total_rescued(&env, &token)
    }

    pub fn sweep_record(env: Env, sweep_id: BytesN<32>) -> Option<SweepRecord> {
        storage::get_sweep_record(&env, &sweep_id)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::types::DataKey;
    use soroban_sdk::{
        testutils::{
            storage::{Instance as _, Persistent as _},
            Address as _, Ledger as _, MockAuth, MockAuthInvoke, MuxedAddress as _,
        },
        token::{StellarAssetClient, TokenClient},
        Env, IntoVal, MuxedAddress,
    };

    fn setup_vault(env: &Env) -> (Address, WFlowVaultClient<'_>, Address, Address, Address) {
        let admin = Address::generate(env);
        let sweeper = Address::generate(env);
        let pauser = Address::generate(env);
        let vault_id = env.register(WFlowVault, (&admin, &sweeper, &pauser));
        let client = WFlowVaultClient::new(env, &vault_id);
        (vault_id, client, admin, sweeper, pauser)
    }

    fn sweep_id_from_byte(env: &Env, b: u8) -> BytesN<32> {
        BytesN::from_array(env, &[b; 32])
    }

    #[test]
    fn stage_f1_constructor_and_vault_info() {
        let env = Env::default();
        let (_vault_id, client, admin, sweeper, pauser) = setup_vault(&env);

        let info = client.vault_info();
        assert_eq!(info.protocol_tag, PROTOCOL_TAG);
        assert_eq!(info.version, 1);
        assert_eq!(info.admin, admin);
        assert_eq!(info.pending_admin, None);
        assert_eq!(info.sweeper, sweeper);
        assert_eq!(info.pauser, pauser);
        assert!(!info.paused);
        assert_eq!(info.sweep_nonce, 0);
        assert_eq!(info.token_count, 0);
        assert_eq!(info.destination_count, 0);
        assert_eq!(info.max_allowed_tokens, MAX_ALLOWED_TOKENS);
        assert_eq!(info.max_allowed_destinations, MAX_ALLOWED_DESTINATIONS);

        client.bump_instance();
        assert_eq!(client.sweep_nonce(), 0);
    }

    #[test]
    #[should_panic]
    fn stage_f1_constructor_rejects_self_as_admin() {
        let env = Env::default();
        let vault_id = Address::generate(&env);
        let sweeper = Address::generate(&env);
        let pauser = Address::generate(&env);
        env.register_at(&vault_id, WFlowVault, (&vault_id, &sweeper, &pauser));
    }

    #[test]
    fn stage_f2_governance_requires_real_scoped_auth() {
        let env = Env::default();
        let (vault_id, client, admin, sweeper, pauser) = setup_vault(&env);
        let treasury = Address::generate(&env);
        let sample_token = Address::generate(&env);
        let cfg = TokenConfig {
            enabled: true,
            max_single_sweep: 100,
            window_ledgers: 17_280,
            window_limit: 500,
        };

        // Unmocked calls to every privileged governance method MUST fail authorization
        assert!(client.try_set_destination(&treasury, &true).is_err());
        assert!(client.try_set_token_config(&sample_token, &cfg).is_err());
        assert!(client.try_remove_token(&sample_token).is_err());
        assert!(client.try_set_sweeper(&treasury).is_err());
        assert!(client.try_set_pauser(&treasury).is_err());
        assert!(client.try_propose_admin(&treasury).is_err());
        assert!(client.try_pause(&pauser).is_err());
        assert!(client.try_pause(&admin).is_err());
        assert!(client.try_unpause().is_err());

        // Sweeper trying to authorize admin-only methods MUST fail
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_set_destination(&treasury, &true).is_err());

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sample_token, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_set_token_config(&sample_token, &cfg).is_err());

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "remove_token",
                args: (&sample_token,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_remove_token(&sample_token).is_err());

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_sweeper",
                args: (&treasury,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_set_sweeper(&treasury).is_err());

        env.mock_auths(&[MockAuth {
            address: &pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_pauser",
                args: (&treasury,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_set_pauser(&treasury).is_err());

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "propose_admin",
                args: (&treasury,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_propose_admin(&treasury).is_err());

        // Scoped admin auth succeeds
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_destination(&treasury, &true);
        assert!(client.is_destination_allowed(&treasury));

        // Self-destination and self-role assignments are rejected even with admin auth
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&vault_id, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_destination(&vault_id, &true),
            Err(Ok(VaultError::SelfDestinationNotAllowed))
        );

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_sweeper",
                args: (&vault_id,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_sweeper(&vault_id),
            Err(Ok(VaultError::SelfRoleNotAllowed))
        );

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_pauser",
                args: (&vault_id,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_pauser(&vault_id),
            Err(Ok(VaultError::SelfRoleNotAllowed))
        );

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "propose_admin",
                args: (&vault_id,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_propose_admin(&vault_id),
            Err(Ok(VaultError::SelfRoleNotAllowed))
        );

        // Pauser can pause with scoped auth, but CANNOT unpause
        env.mock_auths(&[MockAuth {
            address: &pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "pause",
                args: (&pauser,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.pause(&pauser);
        assert!(client.vault_info().paused);

        env.mock_auths(&[MockAuth {
            address: &pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "unpause",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_unpause().is_err());

        // Admin can unpause and can also pause with scoped auth
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "unpause",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.unpause();
        assert!(!client.vault_info().paused);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "pause",
                args: (&admin,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.pause(&admin);
        assert!(client.vault_info().paused);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "unpause",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.unpause();

        // Unauthorized caller cannot pause
        let attacker = Address::generate(&env);
        assert_eq!(
            client.try_pause(&attacker),
            Err(Ok(VaultError::Unauthorized))
        );
    }

    #[test]
    fn stage_f2_role_rotation_revokes_previous_sweeper_and_pauser() {
        let env = Env::default();
        let (vault_id, client, admin, old_sweeper, old_pauser) = setup_vault(&env);
        let new_sweeper = Address::generate(&env);
        let new_pauser = Address::generate(&env);

        // Rotate sweeper
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_sweeper",
                args: (&new_sweeper,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_sweeper(&new_sweeper);
        assert_eq!(client.vault_info().sweeper, new_sweeper);

        // Rotate pauser
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_pauser",
                args: (&new_pauser,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_pauser(&new_pauser);
        assert_eq!(client.vault_info().pauser, new_pauser);

        // Old pauser is immediately rejected
        env.mock_auths(&[MockAuth {
            address: &old_pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "pause",
                args: (&old_pauser,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_pause(&old_pauser),
            Err(Ok(VaultError::Unauthorized))
        );

        // New pauser can pause
        env.mock_auths(&[MockAuth {
            address: &new_pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "pause",
                args: (&new_pauser,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.pause(&new_pauser);
        assert!(client.vault_info().paused);

        // Unpause and verify old_sweeper is rejected on sweep
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "unpause",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.unpause();

        let tok = Address::generate(&env);
        let dest = Address::generate(&env);
        let id = sweep_id_from_byte(&env, 7);
        env.mock_auths(&[MockAuth {
            address: &old_sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id, &tok, &dest, 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_sweep(&0, &id, &tok, &dest, &10).is_err());
    }

    #[test]
    fn stage_f2_two_step_admin_rotation() {
        let env = Env::default();
        let (vault_id, client, admin, _sweeper, _pauser) = setup_vault(&env);
        let new_admin = Address::generate(&env);

        assert_eq!(
            client.try_accept_admin(),
            Err(Ok(VaultError::NoPendingAdmin))
        );

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "propose_admin",
                args: (&new_admin,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.propose_admin(&new_admin);
        assert_eq!(client.vault_info().pending_admin, Some(new_admin.clone()));
        assert_eq!(client.vault_info().admin, admin);

        // Old admin cannot unilaterally accept on behalf of new_admin
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "accept_admin",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_accept_admin().is_err());

        // New admin accepts with scoped auth
        env.mock_auths(&[MockAuth {
            address: &new_admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "accept_admin",
                args: ().into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.accept_admin();
        assert_eq!(client.vault_info().admin, new_admin);
        assert_eq!(client.vault_info().pending_admin, None);
    }

    #[test]
    fn stage_f2_hard_allowlist_bounds_enforced() {
        let env = Env::default();
        let (vault_id, client, admin, _sweeper, _pauser) = setup_vault(&env);

        let cfg = TokenConfig {
            enabled: true,
            max_single_sweep: 100_000_000,
            window_ledgers: 17_280,
            window_limit: 500_000_000,
        };

        let mut first_token = None;
        for _ in 0..MAX_ALLOWED_TOKENS {
            let tok = Address::generate(&env);
            if first_token.is_none() {
                first_token = Some(tok.clone());
            }
            env.mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &vault_id,
                    fn_name: "set_token_config",
                    args: (&tok, &cfg).into_val(&env),
                    sub_invokes: &[],
                },
            }]);
            client.set_token_config(&tok, &cfg);
        }
        assert_eq!(client.vault_info().token_count, MAX_ALLOWED_TOKENS);

        let extra_token = Address::generate(&env);
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&extra_token, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_token_config(&extra_token, &cfg),
            Err(Ok(VaultError::TokenAllowlistFull))
        );

        let removed_tok = first_token.unwrap();
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "remove_token",
                args: (&removed_tok,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.remove_token(&removed_tok);
        assert_eq!(client.vault_info().token_count, MAX_ALLOWED_TOKENS - 1);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&extra_token, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&extra_token, &cfg);
        assert_eq!(client.vault_info().token_count, MAX_ALLOWED_TOKENS);

        for _ in 0..MAX_ALLOWED_DESTINATIONS {
            let dest = Address::generate(&env);
            env.mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &vault_id,
                    fn_name: "set_destination",
                    args: (&dest, true).into_val(&env),
                    sub_invokes: &[],
                },
            }]);
            client.set_destination(&dest, &true);
        }
        assert_eq!(
            client.vault_info().destination_count,
            MAX_ALLOWED_DESTINATIONS
        );

        let extra_dest = Address::generate(&env);
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&extra_dest, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_destination(&extra_dest, &true),
            Err(Ok(VaultError::DestinationAllowlistFull))
        );
    }

    #[test]
    fn stage_f3_real_sac_muxed_deposit_authorized_sweep_limits_replay_and_rescue() {
        let env = Env::default();
        env.ledger().set_sequence_number(100);

        let (vault_id, client, admin, sweeper, pauser) = setup_vault(&env);
        let treasury = Address::generate(&env);
        let unallowlisted_dest = Address::generate(&env);
        let depositor = Address::generate(&env);
        let token_issuer = Address::generate(&env);

        // Register a genuine SAC token + a second unallowlisted stray SAC token
        let sac = env.register_stellar_asset_contract_v2(token_issuer.clone());
        let sac_id = sac.address();
        let sac_admin_client = StellarAssetClient::new(&env, &sac_id);
        let sac_token = TokenClient::new(&env, &sac_id);

        let stray_sac = env.register_stellar_asset_contract_v2(token_issuer.clone());
        let stray_sac_id = stray_sac.address();
        let stray_admin_client = StellarAssetClient::new(&env, &stray_sac_id);
        let stray_token = TokenClient::new(&env, &stray_sac_id);

        // Mint 200M stroops to depositor using scoped issuer auth (NO mock_all_auths)
        env.mock_auths(&[MockAuth {
            address: &token_issuer,
            invoke: &MockAuthInvoke {
                contract: &sac_id,
                fn_name: "mint",
                args: (&depositor, 200_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        sac_admin_client.mint(&depositor, &200_000_000);

        // Deposit 100M stroops via CAP-84 MuxedAddress (W-address with u64 > 2^53)
        let muxed_vault = MuxedAddress::new(vault_id.clone(), 9_007_199_254_740_993u64);
        env.mock_auths(&[MockAuth {
            address: &depositor,
            invoke: &MockAuthInvoke {
                contract: &sac_id,
                fn_name: "transfer",
                args: (&depositor, &muxed_vault, 100_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        sac_token.transfer(&depositor, &muxed_vault, &100_000_000);

        // Deposit 25M stroops unattributed directly to base C-address
        env.mock_auths(&[MockAuth {
            address: &depositor,
            invoke: &MockAuthInvoke {
                contract: &sac_id,
                fn_name: "transfer",
                args: (&depositor, &vault_id, 25_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        sac_token.transfer(&depositor, &vault_id, &25_000_000);

        assert_eq!(client.vault_balance(&sac_id), 125_000_000);

        // Configure token & treasury allowlist with scoped admin auth
        let cfg = TokenConfig {
            enabled: true,
            max_single_sweep: 60_000_000,
            window_ledgers: 17_280,
            window_limit: 80_000_000,
        };
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sac_id, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&sac_id, &cfg);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_destination(&treasury, &true);

        let id1 = sweep_id_from_byte(&env, 1);

        // 1. Unmocked sweep MUST fail auth
        assert!(client
            .try_sweep(&0, &id1, &sac_id, &treasury, &60_000_000)
            .is_err());

        // 2. Wrong signer (admin instead of sweeper) MUST fail auth
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &treasury, 60_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client
            .try_sweep(&0, &id1, &sac_id, &treasury, &60_000_000)
            .is_err());

        // 3. Non-allowlisted destination MUST fail
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &unallowlisted_dest, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id1, &sac_id, &unallowlisted_dest, &10_000_000),
            Err(Ok(VaultError::DestinationNotAllowed))
        );

        // 4. Over single-sweep cap MUST fail
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &treasury, 60_000_001i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id1, &sac_id, &treasury, &60_000_001),
            Err(Ok(VaultError::ExceedsSingleSweepLimit))
        );

        // 5. Real authorized sweep with EXACT scoped sweeper auth (sub_invokes: &[])!
        //    Proves vault contract authorizes its own internal SAC transfer natively.
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &treasury, 60_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        let used_nonce = client.sweep(&0, &id1, &sac_id, &treasury, &60_000_000);
        assert_eq!(used_nonce, 0);
        assert_eq!(client.sweep_nonce(), 1);
        assert_eq!(sac_token.balance(&treasury), 60_000_000);
        assert_eq!(client.vault_balance(&sac_id), 65_000_000);
        assert_eq!(client.total_swept(&sac_id), 60_000_000);
        assert_eq!(client.window_spent(&sac_id, &0), 60_000_000);
        assert_eq!(
            client.sweep_record(&id1),
            Some(SweepRecord {
                nonce: 0,
                ledger: 100,
                token: sac_id.clone(),
                destination: treasury.clone(),
                amount: 60_000_000,
                is_rescue: false,
            })
        );

        // 6. Replay with stale nonce MUST fail (InvalidNonce)
        let id2 = sweep_id_from_byte(&env, 2);
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id2, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id2, &sac_id, &treasury, &10_000_000),
            Err(Ok(VaultError::InvalidNonce))
        );

        // 7. Replay with reused sweep_id and next nonce MUST fail (SweepIdAlreadyUsed)
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (1u64, &id1, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&1, &id1, &sac_id, &treasury, &10_000_000),
            Err(Ok(VaultError::SweepIdAlreadyUsed))
        );

        // 8. Fixed ledger window cap check: 60M + 30M > 80M fails; 60M + 20M == 80M succeeds
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (1u64, &id2, &sac_id, &treasury, 30_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&1, &id2, &sac_id, &treasury, &30_000_000),
            Err(Ok(VaultError::ExceedsWindowLimit))
        );

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (1u64, &id2, &sac_id, &treasury, 20_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(client.sweep(&1, &id2, &sac_id, &treasury, &20_000_000), 1);
        assert_eq!(client.window_spent(&sac_id, &0), 80_000_000);

        // 9. Advance to next fixed ledger window (bucket 1 at ledger 17_280) -> sweep succeeds again
        env.ledger().set_sequence_number(17_280);
        let id3 = sweep_id_from_byte(&env, 3);
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (2u64, &id3, &sac_id, &treasury, 20_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(client.sweep(&2, &id3, &sac_id, &treasury, &20_000_000), 2);
        assert_eq!(client.window_spent(&sac_id, &1), 20_000_000);
        assert_eq!(client.total_swept(&sac_id), 100_000_000);
        assert_eq!(client.vault_balance(&sac_id), 25_000_000);

        // 10. Pause blocks normal sweep, while Admin rescue_token evacuates remaining 25M AND stray token
        env.mock_auths(&[MockAuth {
            address: &pauser,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "pause",
                args: (&pauser,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.pause(&pauser);

        let id4 = sweep_id_from_byte(&env, 4);
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (3u64, &id4, &sac_id, &treasury, 25_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&3, &id4, &sac_id, &treasury, &25_000_000),
            Err(Ok(VaultError::VaultPaused))
        );

        // Unmocked rescue_token MUST fail auth
        assert!(client
            .try_rescue_token(&3, &id4, &sac_id, &treasury, &25_000_000)
            .is_err());

        // Admin rescue_token rejects unallowlisted destination even while paused
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "rescue_token",
                args: (3u64, &id4, &sac_id, &unallowlisted_dest, 25_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_rescue_token(&3, &id4, &sac_id, &unallowlisted_dest, &25_000_000),
            Err(Ok(VaultError::DestinationNotAllowed))
        );

        // Admin rescue_token rejects self-token (token == vault_id)
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "rescue_token",
                args: (3u64, &id4, &vault_id, &treasury, 25_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_rescue_token(&3, &id4, &vault_id, &treasury, &25_000_000),
            Err(Ok(VaultError::InvalidConfig))
        );

        // Admin rescue_token succeeds to allowlisted treasury while paused
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "rescue_token",
                args: (3u64, &id4, &sac_id, &treasury, 25_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.rescue_token(&3, &id4, &sac_id, &treasury, &25_000_000),
            3
        );
        assert_eq!(client.total_rescued(&sac_id), 25_000_000);
        assert_eq!(client.vault_balance(&sac_id), 0);
        assert_eq!(sac_token.balance(&treasury), 125_000_000);

        // Verify expanded accounting invariant: attributed(100M) + unattributed(25M) - swept(100M) - rescued(25M) == 0
        let opening_balance = 0i128;
        assert_eq!(
            opening_balance + 100_000_000 + 25_000_000
                - client.total_swept(&sac_id)
                - client.total_rescued(&sac_id),
            client.vault_balance(&sac_id)
        );

        // Admin can also rescue an unallowlisted stray SAC token accidentally sent to VAULT_C
        env.mock_auths(&[MockAuth {
            address: &token_issuer,
            invoke: &MockAuthInvoke {
                contract: &stray_sac_id,
                fn_name: "mint",
                args: (&vault_id, 7_777_777i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        stray_admin_client.mint(&vault_id, &7_777_777);
        assert_eq!(client.vault_balance(&stray_sac_id), 7_777_777);

        let id5 = sweep_id_from_byte(&env, 5);
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "rescue_token",
                args: (4u64, &id5, &stray_sac_id, &treasury, 7_777_777i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.rescue_token(&4, &id5, &stray_sac_id, &treasury, &7_777_777),
            4
        );
        assert_eq!(stray_token.balance(&treasury), 7_777_777);
        assert_eq!(client.vault_balance(&stray_sac_id), 0);
        assert_eq!(client.total_rescued(&stray_sac_id), 7_777_777);
    }

    #[test]
    fn stage_f4_edge_cases_and_negative_controls() {
        let env = Env::default();
        let (vault_id, client, admin, sweeper, _pauser) = setup_vault(&env);
        let treasury = Address::generate(&env);
        let token_issuer = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(token_issuer.clone());
        let sac_id = sac.address();

        let bad_configs = [
            TokenConfig {
                enabled: true,
                max_single_sweep: 0,
                window_ledgers: 17_280,
                window_limit: 100,
            },
            TokenConfig {
                enabled: true,
                max_single_sweep: 100,
                window_ledgers: 0,
                window_limit: 100,
            },
            TokenConfig {
                enabled: true,
                max_single_sweep: 200,
                window_ledgers: 17_280,
                window_limit: 100,
            },
        ];
        for bad in bad_configs {
            env.mock_auths(&[MockAuth {
                address: &admin,
                invoke: &MockAuthInvoke {
                    contract: &vault_id,
                    fn_name: "set_token_config",
                    args: (&sac_id, &bad).into_val(&env),
                    sub_invokes: &[],
                },
            }]);
            assert_eq!(
                client.try_set_token_config(&sac_id, &bad),
                Err(Ok(VaultError::InvalidConfig))
            );
        }

        let valid_disabled = TokenConfig {
            enabled: false,
            max_single_sweep: 100,
            window_ledgers: 17_280,
            window_limit: 500,
        };
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&vault_id, &valid_disabled).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_set_token_config(&vault_id, &valid_disabled),
            Err(Ok(VaultError::InvalidConfig))
        );

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sac_id, &valid_disabled).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&sac_id, &valid_disabled);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_destination(&treasury, &true);

        let id = sweep_id_from_byte(&env, 9);

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id, &sac_id, &treasury, 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id, &sac_id, &treasury, &10),
            Err(Ok(VaultError::TokenNotAllowed))
        );

        for bad_amt in [0i128, -1i128] {
            env.mock_auths(&[MockAuth {
                address: &sweeper,
                invoke: &MockAuthInvoke {
                    contract: &vault_id,
                    fn_name: "sweep",
                    args: (0u64, &id, &sac_id, &treasury, bad_amt).into_val(&env),
                    sub_invokes: &[],
                },
            }]);
            assert_eq!(
                client.try_sweep(&0, &id, &sac_id, &treasury, &bad_amt),
                Err(Ok(VaultError::InvalidAmount))
            );
        }

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id, &sac_id, &vault_id, 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id, &sac_id, &vault_id, &10),
            Err(Ok(VaultError::SelfDestinationNotAllowed))
        );

        let valid_enabled = TokenConfig {
            enabled: true,
            max_single_sweep: 100,
            window_ledgers: 17_280,
            window_limit: 500,
        };
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sac_id, &valid_enabled).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&sac_id, &valid_enabled);

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id, &sac_id, &treasury, 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id, &sac_id, &treasury, &10),
            Err(Ok(VaultError::InsufficientVaultBalance))
        );

        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "rescue_token",
                args: (0u64, &id, &sac_id, &treasury, 10i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client
            .try_rescue_token(&0, &id, &sac_id, &treasury, &10)
            .is_err());
    }

    #[test]
    fn stage_f5_persistent_ttl_bumps_and_ledger_advancement_replay_safety() {
        let env = Env::default();
        env.ledger().set_sequence_number(1_000);

        let (vault_id, client, admin, sweeper, _pauser) = setup_vault(&env);
        let treasury = Address::generate(&env);
        let token_issuer = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(token_issuer.clone());
        let sac_id = sac.address();
        let sac_admin_client = StellarAssetClient::new(&env, &sac_id);

        env.mock_auths(&[MockAuth {
            address: &token_issuer,
            invoke: &MockAuthInvoke {
                contract: &sac_id,
                fn_name: "mint",
                args: (&vault_id, 50_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        sac_admin_client.mint(&vault_id, &50_000_000);

        let cfg = TokenConfig {
            enabled: true,
            max_single_sweep: 20_000_000,
            window_ledgers: 17_280,
            window_limit: 40_000_000,
        };
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sac_id, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&sac_id, &cfg);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_destination(&treasury, &true);

        let id1 = sweep_id_from_byte(&env, 42);
        let unused_id = sweep_id_from_byte(&env, 99);

        // Before sweep: bump_sweep_record returns false for unused ID, bump_token_accounting is a safe no-op
        assert!(!client.bump_sweep_record(&unused_id));
        client.bump_token_accounting(&sac_id);

        // Execute sweep #0
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(client.sweep(&0, &id1, &sac_id, &treasury, &10_000_000), 0);

        // Permissionless TTL bumps succeed for existing records & accounting
        assert!(client.bump_sweep_record(&id1));
        client.bump_token_accounting(&sac_id);
        client.bump_instance();

        // Advance ledger significantly and re-bump; verify nonce, accounting, and replay protection persist
        env.ledger().set_sequence_number(1_000 + 17_280 * 20);
        client.bump_instance();
        client.bump_token_accounting(&sac_id);
        assert!(client.bump_sweep_record(&id1));

        assert_eq!(client.sweep_nonce(), 1);
        assert_eq!(client.total_swept(&sac_id), 10_000_000);
        assert!(client.sweep_record(&id1).is_some());

        // Stale nonce still blocked
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &unused_id, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &unused_id, &sac_id, &treasury, &10_000_000),
            Err(Ok(VaultError::InvalidNonce))
        );

        // Reused sweep_id with current nonce still blocked
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (1u64, &id1, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&1, &id1, &sac_id, &treasury, &10_000_000),
            Err(Ok(VaultError::SweepIdAlreadyUsed))
        );
    }

    #[test]
    fn stage_3a_local_persistent_archival_ttl_and_nonce_defense_in_depth() {
        // NOTE ON VERIFICATION SCOPE:
        // This local soroban-sdk test verifies:
        //   1. Exact persistent TTL initialization & bump_sweep_record / bump_token_accounting extensions.
        //   2. Local mock-host behavior once sequence_number advances strictly past UsedSweepId's TTL
        //      while the vault instance remains alive.
        //   3. Monotonic instance-stored SweepNonce defense-in-depth blocking replay of prior nonces.
        // It does NOT simulate Stellar Core's real Hot Archive BucketList, RestoreFootprintOp,
        // or Core footprint rejection — those require real Stellar Testnet / stellar-core verification.
        let env = Env::default();
        let initial_seq = 1_000u32;
        env.ledger().set_sequence_number(initial_seq);

        let (vault_id, client, admin, sweeper, _pauser) = setup_vault(&env);
        let treasury = Address::generate(&env);
        let token_issuer = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(token_issuer.clone());
        let sac_id = sac.address();
        let sac_admin_client = StellarAssetClient::new(&env, &sac_id);

        env.mock_auths(&[MockAuth {
            address: &token_issuer,
            invoke: &MockAuthInvoke {
                contract: &sac_id,
                fn_name: "mint",
                args: (&vault_id, 50_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        sac_admin_client.mint(&vault_id, &50_000_000);

        let cfg = TokenConfig {
            enabled: true,
            max_single_sweep: 20_000_000,
            window_ledgers: 17_280,
            window_limit: 40_000_000,
        };
        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_token_config",
                args: (&sac_id, &cfg).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_token_config(&sac_id, &cfg);

        env.mock_auths(&[MockAuth {
            address: &admin,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "set_destination",
                args: (&treasury, true).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        client.set_destination(&treasury, &true);

        let id1 = sweep_id_from_byte(&env, 77);
        let id2 = sweep_id_from_byte(&env, 78);

        // Execute sweep #0 -> creates persistent UsedSweepId(id1) and TotalSwept(sac_id)
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id1, &sac_id, &treasury, 10_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(client.sweep(&0, &id1, &sac_id, &treasury, &10_000_000), 0);

        let (initial_sweep_ttl, initial_acct_ttl, initial_instance_ttl) =
            env.as_contract(&vault_id, || {
                (
                    env.storage()
                        .persistent()
                        .get_ttl(&DataKey::UsedSweepId(id1.clone())),
                    env.storage()
                        .persistent()
                        .get_ttl(&DataKey::TotalSwept(sac_id.clone())),
                    env.storage().instance().get_ttl(),
                )
            });
        assert!(initial_sweep_ttl > 0);
        assert!(initial_acct_ttl > 0);
        assert!(initial_instance_ttl > 0);

        // Age halfway through persistent TTL and verify permissionless bumps extend both TTLs
        let half_age = (initial_sweep_ttl / 2).max(1) + 1;
        env.ledger().set_sequence_number(initial_seq + half_age);
        client.bump_instance();
        client.bump_token_accounting(&sac_id);
        assert!(client.bump_sweep_record(&id1));

        let bumped_sweep_ttl = env.as_contract(&vault_id, || {
            env.storage()
                .persistent()
                .get_ttl(&DataKey::UsedSweepId(id1.clone()))
        });
        assert!(
            bumped_sweep_ttl >= initial_sweep_ttl,
            "bump_sweep_record must restore persistent TTL headroom"
        );

        // Now keep ONLY the vault instance alive across multiple steps while letting UsedSweepId(id1)
        // age strictly past its live_until ledger (without calling bump_sweep_record).
        let mut current_seq = initial_seq + half_age;
        let expiry_target = current_seq + bumped_sweep_ttl + 100;
        let step = (initial_instance_ttl / 2).max(1);
        while current_seq < expiry_target {
            current_seq = (current_seq + step).min(expiry_target);
            env.ledger().set_sequence_number(current_seq);
            client.bump_instance();
        }

        // Defense-in-depth invariant #1:
        // Instance-stored monotonic SweepNonce MUST remain 1 and reject any replay of nonce 0,
        // even after UsedSweepId(id1)'s persistent TTL has elapsed.
        assert_eq!(client.sweep_nonce(), 1);
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (0u64, &id2, &sac_id, &treasury, 5_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&0, &id2, &sac_id, &treasury, &5_000_000),
            Err(Ok(VaultError::InvalidNonce))
        );

        // Local soroban-sdk mock-host archival check:
        // Verify whether an expired persistent entry is still preserved/restorable locally
        // (and document the exact local host behavior explicitly).
        let post_ttl_record = client.sweep_record(&id1);
        assert!(
            post_ttl_record.is_some(),
            "soroban-sdk local host keeps persistent entries auto-restorable rather than permanently deleting them"
        );
        env.mock_auths(&[MockAuth {
            address: &sweeper,
            invoke: &MockAuthInvoke {
                contract: &vault_id,
                fn_name: "sweep",
                args: (1u64, &id1, &sac_id, &treasury, 5_000_000i128).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_sweep(&1, &id1, &sac_id, &treasury, &5_000_000),
            Err(Ok(VaultError::SweepIdAlreadyUsed))
        );
    }
}
