// Stablecoin Corridors extension config (Celo mainnet).
// Corridor: USDT -> cNGN via Textile FX RFQ v2.
// PayPerTask identity carried over from the Verified Agent Payments entry:
// ERC-8004 agent ID 10086, Self Agent ID 206. Credited transactions must
// carry the Loops-assigned attribution tag (see scripts/attribution.mjs).

export const CHAIN_ID = 42220; // Celo mainnet
export const RPC_URL = "https://forno.celo.org";
export const EXPLORER = "https://celoscan.io";

export const USDT_ADDRESS = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e";
export const CNGN_ADDRESS = "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f";

// Verified onchain 2026-11-26 via decimals(): both tokens use 6 decimals.
export const USDT_DECIMALS = 6;
export const CNGN_DECIMALS = 6;

export const TEXTILE_API_BASE = "https://api.textilecredit.com/v2";
// Firm requests can hold ~70s server-side on a cold corridor; docs say 75s.
export const FIRM_QUOTE_TIMEOUT_MS = 75_000;

// Textile mainnet floor is $1 of notional; keep corridor bounties at/above it.
export const MIN_BOUNTY_USDT = "1";
export const DEFAULT_BOUNTY_USDT = "5";
export const DEFAULT_MAX_SLIPPAGE_BPS = 100; // 1% vs preview

export const ERC8004_AGENT_ID = 10086;
export const SELF_AGENT_ID = 206;
export const PAYPERTASK_CONTRACT = "0x92bf7D34ea98E698461C7786f68787f8858BE3B6";

// Dry-run-only stand-in so the indicative plan can be built without a real
// recipient. Live mode refuses this address.
export const DEMO_WORKER_PLACEHOLDER = "0x1111111111111111111111111111111111111111";
