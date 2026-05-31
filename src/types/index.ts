/**
 * Shared domain types for the DNA Sol Wallet bot.
 */

/** DEX / launchpad / aggregator venues we can attribute a BUY to. */
export type Dex =
  | 'Raydium'
  | 'Meteora'
  | 'Pump.fun'
  | 'PumpSwap'
  | 'Jupiter'
  | 'Orca'
  | 'Other DEX'
  | 'Unknown';

/** Why a wallet was flagged as cabal/dev (for transparent reporting). */
export type CabalReason = 'same-block-bundle' | 'common-funder';

/** A single detected BUY of the target token by one wallet in one transaction. */
export interface BuyEvent {
  /** Owner wallet (base58) that received the token. */
  readonly wallet: string;
  /** Transaction signature. */
  readonly signature: string;
  /** Slot (block) the transaction landed in. */
  readonly slot: number;
  /** Unix timestamp (seconds) of the block. */
  readonly blockTime: number;
  /** Seconds elapsed since t0 (LP creation). Can be 0. */
  readonly relativeSeconds: number;
  /** SOL spent on this buy (already converted from lamports). */
  readonly solSpent: number;
  /** Venue the buy was routed through. */
  readonly dex: Dex;
}

/** Per-wallet aggregation across all of its buys inside the window. */
export interface AggregatedBuyer {
  readonly wallet: string;
  /** Sum of SOL spent across every qualifying buy in the window. */
  totalSolSpent: number;
  /** Number of distinct buy transactions in the window. */
  buyCount: number;
  /** The earliest buy (used for timing / tier classification). */
  firstBuy: BuyEvent;
  /** Distinct venues this wallet used. */
  dexes: Dex[];
  /** Slot of the earliest buy (used for same-block cabal clustering). */
  firstSlot: number;
  /** Flagged as part of a same-block bundle or common-funder cluster (likely dev/cabal). */
  isCabal: boolean;
  /** Specific reasons the wallet was flagged (empty when not flagged). */
  cabalReasons: CabalReason[];
  /** The funding wallet that bankrolled this buyer just before launch, if detected. */
  funder?: string;
}

/** Which tier a buyer belongs to. */
export type Tier = 'TIER_1' | 'TIER_2';

/** Lightweight token identity used to make reports human-readable. */
export interface TokenMeta {
  readonly mint: string;
  /** Ticker symbol, e.g. "BONK". Undefined when unknown. */
  readonly symbol: string | undefined;
  /** Full name, e.g. "Bonk". Undefined when unknown. */
  readonly name: string | undefined;
}

/** Fully-assembled data handed to the Telegram formatter. */
export interface ReportData {
  readonly mint: string;
  /** Resolved token identity (symbol/name) when available. */
  readonly tokenMeta?: TokenMeta;
  readonly solPriceUsd: number;
  readonly priceSource: string;
  readonly minBuySol: number;
  readonly windowSeconds: number;
  readonly tier1MaxSeconds: number;
  readonly t0BlockTime: number;
  /** Venue detected at t0 (LP/curve creation). */
  readonly t0Dex: Dex;
  readonly tier1: readonly AggregatedBuyer[];
  readonly tier2: readonly AggregatedBuyer[];
  /** Total qualifying wallets found before applying the TOP_LIMIT. */
  readonly totalQualifyingWallets: number;
  readonly generatedAt: number;
}

/** Result of locating the liquidity pool creation moment (t0). */
export interface LpCreation {
  /** Unix seconds when the pool/curve was first seen on a DEX program. */
  readonly t0BlockTime: number;
  /** Slot of t0. */
  readonly t0Slot: number;
  /** Signature of the creation/first-DEX transaction. */
  readonly signature: string;
  /** Venue detected at creation. */
  readonly dex: Dex;
}

/** Input parameters for a single extraction run. */
export interface ExtractionInput {
  /** Token mint address (base58). */
  readonly mint: string;
  /** Window length in seconds since t0. */
  readonly windowSeconds: number;
  /**
   * Optional explicit t0 (unix seconds). When provided, on-chain LP-creation
   * discovery is skipped — useful when you already know the launch time and
   * want to avoid an expensive history scan.
   */
  readonly startTimeOverride?: number;
}


// ==========================================================================
// Layer 2 — Smart Money DNA (cross-token correlation)
// ==========================================================================

/** One token in which a wallet appeared as a qualifying early buyer. */
export interface TokenAppearance {
  readonly mint: string;
  /** Ticker symbol if known (for readable per-token breakdowns). */
  readonly symbol: string | undefined;
  readonly tier: Tier;
  /** SOL spent by the wallet in this token's window. */
  readonly solSpent: number;
  /** Seconds after t0 of the wallet's first buy in this token. */
  readonly relativeSeconds: number;
  /** Whether the wallet was flagged as cabal/dev in this token. */
  readonly isCabal: boolean;
}

/** Aggregated cross-token profile for a single wallet. */
export interface WalletDnaProfile {
  readonly wallet: string;
  /** Number of DISTINCT tokens the wallet was an early buyer in. */
  appearances: number;
  /** Per-token breakdown. */
  readonly tokens: TokenAppearance[];
  tier1Count: number;
  tier2Count: number;
  /** SOL spent summed across every token. */
  totalSolSpent: number;
  /** totalSolSpent / appearances. */
  avgSolPerToken: number;
  /** In how many tokens the wallet was flagged as cabal/dev. */
  cabalAppearances: number;
  /** Composite DNA score (higher = stronger smart-money signal). */
  dnaScore: number;
}

/** Fully-assembled DNA leaderboard handed to the Telegram formatter. */
export interface DnaReport {
  readonly tokensAnalyzed: readonly string[];
  /** Resolved identities for analyzed tokens (parallel to tokensAnalyzed where known). */
  readonly tokenMetas?: readonly TokenMeta[];
  readonly totalTokens: number;
  readonly solPriceUsd: number;
  readonly priceSource: string;
  readonly minAppearances: number;
  readonly minBuySol: number;
  /** Top N profiles (after min-appearances filter + ranking). */
  readonly profiles: readonly WalletDnaProfile[];
  /** Count of recurring wallets before TOP_LIMIT trimming. */
  readonly totalRecurringWallets: number;
  readonly generatedAt: number;
}

/** Per-token extraction outcome fed into the correlation engine. */
export interface TokenExtraction {
  readonly mint: string;
  /** Token identity (symbol/name) if resolved. */
  readonly meta?: TokenMeta;
  /** All qualifying buyers (cabal-flagged) for this token. */
  readonly buyers: readonly AggregatedBuyer[];
}
