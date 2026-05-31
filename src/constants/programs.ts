/**
 * On-chain program IDs for the venues we attribute BUYs to, plus a few
 * well-known system addresses used during transaction parsing.
 *
 * NOTE: Program IDs are stable, but DEXes ship new program versions over time.
 * Keep this list in one place so it is trivial to extend.
 */
import type { Dex } from '../types';

/** Wrapped SOL mint. */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/** SPL Token + Token-2022 program ids (used to recognise token movements). */
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpoRb1q';

/** Map of programId -> venue label. */
export const DEX_PROGRAMS: Readonly<Record<string, Dex>> = {
  // ---- Raydium ----
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium', // AMM v4
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium', // CLMM
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'Raydium', // CPMM
  routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS: 'Raydium', // Router

  // ---- Meteora ----
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora', // DLMM
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: 'Meteora', // Dynamic AMM (pools)
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: 'Meteora', // Dynamic Bonding Curve (DBC)

  // ---- Pump.fun ----
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'Pump.fun', // bonding curve
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'PumpSwap', // Pump AMM (post-migration)

  // ---- Orca ----
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca', // Whirlpools

  // ---- Jupiter (aggregator/router) ----
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter', // v6
  JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB: 'Jupiter', // v4
  JUP2jxvXaqu7NQY1GmNF4m1vodw12LVXYxbFL2uJvfo: 'Jupiter', // v2/v3 (legacy)
};

/**
 * Aggregators/routers. Trades may be ROUTED through these without a known AMM
 * program appearing at the top level. We still treat them as a tradable venue.
 */
export const AGGREGATOR_PROGRAM_IDS: ReadonlySet<string> = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB',
  'JUP2jxvXaqu7NQY1GmNF4m1vodw12LVXYxbFL2uJvfo',
]);

/** Fast lookup set of all DEX program ids. */
export const DEX_PROGRAM_IDS: ReadonlySet<string> = new Set(
  Object.keys(DEX_PROGRAMS),
);

/** SPL token program ids (both classic and 2022). */
export const TOKEN_PROGRAM_IDS: ReadonlySet<string> = new Set([
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
]);

/** Pump.fun bonding-curve program (for PDA derivation). */
export const PUMP_FUN_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

/**
 * Resolve a venue label from any program id present in a transaction.
 * Returns 'Unknown' when none of the supplied ids is a known DEX.
 */
export function resolveDex(programIds: Iterable<string>): Dex {
  for (const id of programIds) {
    const venue = DEX_PROGRAMS[id];
    if (venue) {
      return venue;
    }
  }
  return 'Unknown';
}
