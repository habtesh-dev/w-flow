use soroban_sdk::{
    contracterror, contractevent, contracttype, symbol_short, Address, BytesN, Symbol,
};

pub const PROTOCOL_TAG: Symbol = symbol_short!("WFLOWVLT");
pub const VERSION: u32 = 1;

/// Hard compile-time bounds on allowlist sizes to bound instance storage rent and CPU.
pub const MAX_ALLOWED_TOKENS: u32 = 16;
pub const MAX_ALLOWED_DESTINATIONS: u32 = 16;

/// Approximate ledgers per day (~5s/ledger). Used only as a sizing constant;
/// rate limiting uses fixed discrete ledger buckets (`ledger_seq / window_ledgers`),
/// NOT a true sliding 24-hour wall-clock window.
pub const LEDGERS_PER_DAY_APPROX: u32 = 17_280;
pub const INSTANCE_BUMP_TARGET: u32 = LEDGERS_PER_DAY_APPROX * 30;
pub const PERSISTENT_BUMP_TARGET: u32 = LEDGERS_PER_DAY_APPROX * 180;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    VaultPaused = 4,
    InvalidAmount = 5,
    InvalidConfig = 6,
    TokenNotAllowed = 7,
    DestinationNotAllowed = 8,
    SelfDestinationNotAllowed = 9,
    TokenAllowlistFull = 10,
    DestinationAllowlistFull = 11,
    ExceedsSingleSweepLimit = 12,
    ExceedsWindowLimit = 13,
    InvalidNonce = 14,
    SweepIdAlreadyUsed = 15,
    InsufficientVaultBalance = 16,
    ArithmeticOverflow = 17,
    NoPendingAdmin = 18,
    SelfRoleNotAllowed = 19,
}

/// Strictly non-muxed Address keys only; CAP-84 W-addresses / MuxedAddress are NEVER stored.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    // Instance storage keys (bounded configuration)
    Admin,
    PendingAdmin,
    Sweeper,
    Pauser,
    Paused,
    SweepNonce,
    TokenCount,
    DestinationCount,
    TokenConfig(Address),
    AllowedDestination(Address),

    // Persistent storage keys (durable replay & accounting records)
    UsedSweepId(BytesN<32>),
    TokenWindowSpent(Address, u64),
    TotalSwept(Address),
    TotalRescued(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenConfig {
    pub enabled: bool,
    pub max_single_sweep: i128,
    /// Fixed ledger window size in ledgers (e.g., 17_280). Not a sliding wall-clock window.
    pub window_ledgers: u32,
    pub window_limit: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SweepRecord {
    pub nonce: u64,
    pub ledger: u32,
    pub token: Address,
    pub destination: Address,
    pub amount: i128,
    pub is_rescue: bool,
}

/// Supplementary contract configuration snapshot.
/// Primary contract identity proof is ALWAYS the on-chain Wasm hash via getLedgerEntries.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInfo {
    pub protocol_tag: Symbol,
    pub version: u32,
    pub network_id: BytesN<32>,
    pub admin: Address,
    pub pending_admin: Option<Address>,
    pub sweeper: Address,
    pub pauser: Address,
    pub paused: bool,
    pub sweep_nonce: u64,
    pub token_count: u32,
    pub destination_count: u32,
    pub max_allowed_tokens: u32,
    pub max_allowed_destinations: u32,
}

#[contractevent(topics = ["wflow_sweep"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SweepEvent {
    #[topic]
    pub token: Address,
    #[topic]
    pub destination: Address,
    pub sweep_id: BytesN<32>,
    pub amount: i128,
    pub nonce: u64,
    pub ledger: u32,
}

#[contractevent(topics = ["wflow_rescue"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RescueEvent {
    #[topic]
    pub token: Address,
    #[topic]
    pub destination: Address,
    pub sweep_id: BytesN<32>,
    pub amount: i128,
    pub nonce: u64,
    pub ledger: u32,
}

#[contractevent(topics = ["wflow_pause"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseEvent {
    pub caller: Address,
    pub paused: bool,
    pub ledger: u32,
}
