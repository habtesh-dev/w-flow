use soroban_sdk::{Address, BytesN, Env};

use crate::types::{
    DataKey, SweepRecord, TokenConfig, VaultError, INSTANCE_BUMP_TARGET, MAX_ALLOWED_DESTINATIONS,
    MAX_ALLOWED_TOKENS, PERSISTENT_BUMP_TARGET,
};

pub fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    let target = INSTANCE_BUMP_TARGET.min(max_ttl);
    let threshold = target / 2;
    env.storage().instance().extend_ttl(threshold, target);
}

fn extend_persistent_key(env: &Env, key: &DataKey) {
    let max_ttl = env.storage().max_ttl();
    let target = PERSISTENT_BUMP_TARGET.min(max_ttl);
    let threshold = target / 2;
    env.storage()
        .persistent()
        .extend_ttl(key, threshold, target);
}

pub fn extend_token_accounting_ttl(env: &Env, token: &Address) {
    let swept_key = DataKey::TotalSwept(token.clone());
    if env.storage().persistent().has(&swept_key) {
        extend_persistent_key(env, &swept_key);
    }
    let rescued_key = DataKey::TotalRescued(token.clone());
    if env.storage().persistent().has(&rescued_key) {
        extend_persistent_key(env, &rescued_key);
    }
}

pub fn extend_sweep_record_ttl(env: &Env, sweep_id: &BytesN<32>) -> bool {
    let key = DataKey::UsedSweepId(sweep_id.clone());
    if env.storage().persistent().has(&key) {
        extend_persistent_key(env, &key);
        true
    } else {
        false
    }
}

pub fn get_admin(env: &Env) -> Result<Address, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(VaultError::NotInitialized)
}

pub fn set_admin(env: &Env, admin: &Address) {
    env.storage().instance().set(&DataKey::Admin, admin);
}

pub fn get_pending_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&DataKey::PendingAdmin)
}

pub fn set_pending_admin(env: &Env, pending: Option<&Address>) {
    match pending {
        Some(addr) => env.storage().instance().set(&DataKey::PendingAdmin, addr),
        None => env.storage().instance().remove(&DataKey::PendingAdmin),
    }
}

pub fn get_sweeper(env: &Env) -> Result<Address, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Sweeper)
        .ok_or(VaultError::NotInitialized)
}

pub fn set_sweeper(env: &Env, sweeper: &Address) {
    env.storage().instance().set(&DataKey::Sweeper, sweeper);
}

pub fn get_pauser(env: &Env) -> Result<Address, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Pauser)
        .ok_or(VaultError::NotInitialized)
}

pub fn set_pauser(env: &Env, pauser: &Address) {
    env.storage().instance().set(&DataKey::Pauser, pauser);
}

pub fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

pub fn set_paused(env: &Env, paused: bool) {
    env.storage().instance().set(&DataKey::Paused, &paused);
}

pub fn get_sweep_nonce(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::SweepNonce)
        .unwrap_or(0u64)
}

pub fn set_sweep_nonce(env: &Env, nonce: u64) {
    env.storage().instance().set(&DataKey::SweepNonce, &nonce);
}

pub fn get_token_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::TokenCount)
        .unwrap_or(0u32)
}

pub fn get_destination_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::DestinationCount)
        .unwrap_or(0u32)
}

pub fn get_token_config(env: &Env, token: &Address) -> Option<TokenConfig> {
    env.storage()
        .instance()
        .get(&DataKey::TokenConfig(token.clone()))
}

pub fn upsert_token_config(
    env: &Env,
    token: &Address,
    config: &TokenConfig,
) -> Result<(), VaultError> {
    if config.max_single_sweep <= 0
        || config.window_ledgers == 0
        || config.window_limit < config.max_single_sweep
    {
        return Err(VaultError::InvalidConfig);
    }

    let key = DataKey::TokenConfig(token.clone());
    let exists = env.storage().instance().has(&key);
    if !exists {
        let count = get_token_count(env);
        if count >= MAX_ALLOWED_TOKENS {
            return Err(VaultError::TokenAllowlistFull);
        }
        env.storage()
            .instance()
            .set(&DataKey::TokenCount, &(count + 1));
    }
    env.storage().instance().set(&key, config);
    Ok(())
}

pub fn remove_token_config(env: &Env, token: &Address) {
    let key = DataKey::TokenConfig(token.clone());
    if env.storage().instance().has(&key) {
        env.storage().instance().remove(&key);
        let count = get_token_count(env);
        env.storage()
            .instance()
            .set(&DataKey::TokenCount, &count.saturating_sub(1));
    }
}

pub fn is_destination_allowed(env: &Env, destination: &Address) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::AllowedDestination(destination.clone()))
        .unwrap_or(false)
}

pub fn set_destination_allowed(
    env: &Env,
    destination: &Address,
    allowed: bool,
) -> Result<(), VaultError> {
    if destination == &env.current_contract_address() {
        return Err(VaultError::SelfDestinationNotAllowed);
    }

    let key = DataKey::AllowedDestination(destination.clone());
    let currently_allowed = env.storage().instance().has(&key);

    if allowed && !currently_allowed {
        let count = get_destination_count(env);
        if count >= MAX_ALLOWED_DESTINATIONS {
            return Err(VaultError::DestinationAllowlistFull);
        }
        env.storage().instance().set(&key, &true);
        env.storage()
            .instance()
            .set(&DataKey::DestinationCount, &(count + 1));
    } else if !allowed && currently_allowed {
        env.storage().instance().remove(&key);
        let count = get_destination_count(env);
        env.storage()
            .instance()
            .set(&DataKey::DestinationCount, &count.saturating_sub(1));
    }
    Ok(())
}

pub fn get_sweep_record(env: &Env, sweep_id: &BytesN<32>) -> Option<SweepRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::UsedSweepId(sweep_id.clone()))
}

pub fn has_sweep_id(env: &Env, sweep_id: &BytesN<32>) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::UsedSweepId(sweep_id.clone()))
}

pub fn set_sweep_record(env: &Env, sweep_id: &BytesN<32>, record: &SweepRecord) {
    let key = DataKey::UsedSweepId(sweep_id.clone());
    env.storage().persistent().set(&key, record);
    extend_persistent_key(env, &key);
}

pub fn get_window_spent(env: &Env, token: &Address, window_bucket: u64) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::TokenWindowSpent(token.clone(), window_bucket))
        .unwrap_or(0i128)
}

pub fn set_window_spent(env: &Env, token: &Address, window_bucket: u64, spent: i128) {
    let key = DataKey::TokenWindowSpent(token.clone(), window_bucket);
    env.storage().persistent().set(&key, &spent);
    extend_persistent_key(env, &key);
}

pub fn get_total_swept(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::TotalSwept(token.clone()))
        .unwrap_or(0i128)
}

pub fn add_total_swept(env: &Env, token: &Address, amount: i128) -> Result<i128, VaultError> {
    let key = DataKey::TotalSwept(token.clone());
    let next = get_total_swept(env, token)
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    env.storage().persistent().set(&key, &next);
    extend_persistent_key(env, &key);
    Ok(next)
}

pub fn get_total_rescued(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::TotalRescued(token.clone()))
        .unwrap_or(0i128)
}

pub fn add_total_rescued(env: &Env, token: &Address, amount: i128) -> Result<i128, VaultError> {
    let key = DataKey::TotalRescued(token.clone());
    let next = get_total_rescued(env, token)
        .checked_add(amount)
        .ok_or(VaultError::ArithmeticOverflow)?;
    env.storage().persistent().set(&key, &next);
    extend_persistent_key(env, &key);
    Ok(next)
}
