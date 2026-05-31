/**
 * On-chain data extraction for the "Smart Money DNA" research bot.
 *
 * Pipeline (retroactive / historical):
 *   1. Page the mint's signature history (bounded, oldest-first).
 *   2. Detect t0 = the first transaction that touches a known DEX program
 *      (= liquidity pool / bonding-curve creation), unless an explicit
 *      start time is supplied.
 *   3. Collect signatures inside [t0, t0 + window].
 *   4. Fetch + parse each transaction in rate-limit-friendly batches with
 *      exponential backoff.
 *   5. Detect BUYs (wallet receives the target token AND spends SOL/WSOL via a
 *      Raydium / Meteora / Pump.fun program), filter by MIN_BUY_SOL.
 *   6. Aggregate per wallet, flag same-block bundles (cabal/dev), classify into
 *      Tier 1 / Tier 2, sort by SOL spent, keep the global TOP N.
 *
 * IMPORTANT (limitation): public RPC `getSignaturesForAddress` only walks
 * newest -> oldest, so reaching an old launch requires traversing history.
 * For old or extremely active tokens, point SOLANA_RPC_URL at a provider with
 * deep history (Helius / Triton / QuickNode) and/or pass an explicit start
 * time. See README for details.
 */
import {
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
  type Commitment,
  type ConfirmedSignatureInfo,
  type Finality,
  type ParsedInstruction,
  type ParsedTransactionWithMeta,
  type PartiallyDecodedInstruction,
  type TokenBalance,
} from '@solana/web3.js';
import type { AppConfig } from '../config';
import {
  AGGREGATOR_PROGRAM_IDS,
  DEX_PROGRAM_IDS,
  TOKEN_PROGRAM_IDS,
  resolveDex,
  WSOL_MINT,
} from '../constants/programs';
import type {
  AggregatedBuyer,
  BuyEvent,
  CabalReason,
  Dex,
  ExtractionInput,
  LpCreation,
} from '../types';
import { mapInBatches, retryWithBackoff } from '../utils/async';
import { logger } from '../utils/logger';

/** Max number of oldest transactions we inspect while hunting for t0. */
const MAX_DISCOVERY_SCAN = 300;
/** Signatures fetched per pagination page (RPC hard max is 1000). */
const SIGNATURE_PAGE_SIZE = 1000;

export class SolanaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SolanaError';
  }
}

export interface ExtractionResult {
  readonly lp: LpCreation;
  /** Top N buyers in Tier 1 (0 .. tier1MaxSeconds). */
  readonly tier1: AggregatedBuyer[];
  /** Top N buyers in Tier 2 (tier1MaxSeconds .. window end). */
  readonly tier2: AggregatedBuyer[];
  /**
   * EVERY wallet that met MIN_BUY_SOL (cabal-flagged, sorted by SOL desc),
   * NOT trimmed to TOP_LIMIT. Used by Layer 2 cross-token correlation.
   */
  readonly allQualifying: AggregatedBuyer[];
  /** Count of wallets that met MIN_BUY_SOL before TOP_LIMIT trimming. */
  readonly totalQualifyingWallets: number;
  /** How many transactions were parsed in the window. */
  readonly scannedTransactions: number;
}

export class SolanaService {
  private readonly primary: Connection;
  private readonly fallback: Connection | undefined;
  private readonly commitment: Commitment;
  /** Finality used for signature/transaction reads ('processed' has no history guarantees). */
  private readonly finality: Finality;

  constructor(private readonly config: AppConfig) {
    this.commitment = config.solana.commitment;
    this.finality = config.solana.commitment === 'finalized' ? 'finalized' : 'confirmed';
    this.primary = new Connection(config.solana.rpcUrl, {
      commitment: this.commitment,
      disableRetryOnRateLimit: true, // we handle backoff ourselves
    });
    this.fallback = config.solana.fallbackRpcUrl
      ? new Connection(config.solana.fallbackRpcUrl, { commitment: this.commitment })
      : undefined;
  }

  // ------------------------------------------------------------------------
  // Public entry point
  // ------------------------------------------------------------------------

  public async extractEarlyBuyers(input: ExtractionInput): Promise<ExtractionResult> {
    const mint = this.parseMint(input.mint);
    const mintStr = mint.toBase58();

    logger.info(`[extract] gathering signature history for mint ${mintStr} ...`);
    const signatures = await this.gatherSignaturesAscending(mint);
    if (signatures.length === 0) {
      throw new SolanaError(
        `No transaction history found for mint ${mintStr}. Check the address and your RPC history depth.`,
      );
    }
    logger.info(`[extract] collected ${signatures.length} signatures (bounded).`);

    const lp = await this.resolveLpCreation(signatures, input);
    logger.info(
      `[extract] t0 = ${new Date(lp.t0BlockTime * 1000).toISOString()} ` +
        `(slot ${lp.t0Slot}, venue ${lp.dex})`,
    );

    const windowEnd = lp.t0BlockTime + input.windowSeconds;
    const windowSignatures = signatures.filter((s) => {
      const t = s.blockTime;
      return typeof t === 'number' && t >= lp.t0BlockTime && t <= windowEnd && s.err === null;
    });
    logger.info(
      `[extract] ${windowSignatures.length} signatures fall inside the ` +
        `${Math.round(input.windowSeconds / 60)}-minute window.`,
    );

    const buyEvents = await this.parseBuyEvents(windowSignatures, mintStr, lp.t0BlockTime);
    logger.info(`[extract] detected ${buyEvents.length} raw BUY events.`);

    const aggregated = this.aggregateByWallet(buyEvents);
    const qualifying = aggregated.filter(
      (b) => b.totalSolSpent >= this.config.filters.minBuySol,
    );
    logger.info(
      `[extract] ${qualifying.length} wallets passed MIN_BUY_SOL ` +
        `(>= ${this.config.filters.minBuySol} SOL).`,
    );

    this.flagCabalBundles(qualifying, lp.t0BlockTime);
    await this.flagCommonFunders(qualifying, lp.t0BlockTime);

    const { tier1, tier2 } = this.rankAndSplit(qualifying);
    const allQualifying = [...qualifying].sort((a, b) => b.totalSolSpent - a.totalSolSpent);

    return {
      lp,
      tier1,
      tier2,
      allQualifying,
      totalQualifyingWallets: qualifying.length,
      scannedTransactions: windowSignatures.length,
    };
  }

  // ------------------------------------------------------------------------
  // RPC plumbing (with fallback + backoff)
  // ------------------------------------------------------------------------

  private async rpc<T>(fn: (conn: Connection) => Promise<T>, label: string): Promise<T> {
    const backoff = {
      maxRetries: this.config.rpc.maxRetries,
      baseMs: this.config.rpc.backoffBaseMs,
      maxMs: this.config.rpc.backoffMaxMs,
      label,
    };
    try {
      return await retryWithBackoff(() => fn(this.primary), backoff);
    } catch (primaryError) {
      if (!this.fallback) {
        throw primaryError;
      }
      logger.warn(`[rpc] primary RPC exhausted for ${label}; switching to fallback.`);
      const fallback = this.fallback;
      return retryWithBackoff(() => fn(fallback), backoff);
    }
  }

  private parseMint(mint: string): PublicKey {
    try {
      return new PublicKey(mint);
    } catch {
      throw new SolanaError(`Invalid mint address: "${mint}"`);
    }
  }

  // ------------------------------------------------------------------------
  // Signature history
  // ------------------------------------------------------------------------

  /**
   * Page through `getSignaturesForAddress` (newest -> oldest), bounded by
   * MAX_SIGNATURE_PAGES, and return the signatures sorted oldest -> newest.
   */
  private async gatherSignaturesAscending(mint: PublicKey): Promise<ConfirmedSignatureInfo[]> {
    const all: ConfirmedSignatureInfo[] = [];
    let before: string | undefined;
    const maxPages = this.config.rpc.maxSignaturePages;

    for (let page = 0; page < maxPages; page += 1) {
      const batch = await this.rpc(
        (conn) =>
          conn.getSignaturesForAddress(
            mint,
            before ? { before, limit: SIGNATURE_PAGE_SIZE } : { limit: SIGNATURE_PAGE_SIZE },
            this.finality,
          ),
        `getSignaturesForAddress(page ${page + 1})`,
      );
      if (batch.length === 0) {
        break;
      }
      all.push(...batch);
      const last = batch[batch.length - 1];
      if (batch.length < SIGNATURE_PAGE_SIZE || last === undefined) {
        break;
      }
      before = last.signature;
      if (page === maxPages - 1) {
        logger.warn(
          `[signatures] hit MAX_SIGNATURE_PAGES (${maxPages}). History may be ` +
            `truncated; t0 detection could be inaccurate for old tokens. ` +
            `Use a deep-history RPC or pass an explicit start time.`,
        );
      }
    }

    // Oldest first. blockTime can be null on some nodes; push those last.
    all.sort((a, b) => (a.blockTime ?? Number.MAX_SAFE_INTEGER) - (b.blockTime ?? Number.MAX_SAFE_INTEGER));
    return all;
  }

  // ------------------------------------------------------------------------
  // t0 / LP creation detection
  // ------------------------------------------------------------------------

  private async resolveLpCreation(
    ascendingSignatures: readonly ConfirmedSignatureInfo[],
    input: ExtractionInput,
  ): Promise<LpCreation> {
    // Explicit override: trust the caller, skip the expensive discovery scan.
    if (typeof input.startTimeOverride === 'number') {
      const anchor =
        ascendingSignatures.find(
          (s) => typeof s.blockTime === 'number' && s.blockTime >= input.startTimeOverride!,
        ) ?? ascendingSignatures[0];
      return {
        t0BlockTime: input.startTimeOverride,
        t0Slot: anchor?.slot ?? 0,
        signature: anchor?.signature ?? '',
        dex: 'Unknown',
      };
    }

    const scanLimit = Math.min(ascendingSignatures.length, MAX_DISCOVERY_SCAN);
    const candidates = ascendingSignatures.slice(0, scanLimit);

    for (const sig of candidates) {
      if (typeof sig.blockTime !== 'number' || sig.err !== null) {
        continue;
      }
      const tx = await this.getParsedTransaction(sig.signature);
      if (!tx) {
        continue;
      }
      const programIds = collectProgramIds(tx);
      const dex = resolveDex(programIds);
      // t0 must be an actual pool/curve creation venue, not an aggregator.
      // Jupiter routes through pools but does not *create* them.
      const isCreationVenue = dex !== 'Unknown' && dex !== 'Jupiter';
      if (isCreationVenue) {
        return {
          t0BlockTime: sig.blockTime,
          t0Slot: sig.slot,
          signature: sig.signature,
          dex,
        };
      }
    }

    throw new SolanaError(
      `Could not locate a liquidity-pool / bonding-curve creation among the ` +
        `oldest ${scanLimit} transactions. The token may not be tradable on a ` +
        `supported DEX, or history is truncated. You can bypass discovery by ` +
        `passing an explicit --start <unixSeconds>.`,
    );
  }

  private getParsedTransaction(signature: string): Promise<ParsedTransactionWithMeta | null> {
    return this.rpc(
      (conn) =>
        conn.getParsedTransaction(signature, {
          maxSupportedTransactionVersion: 0,
          commitment: this.finality,
        }),
      `getParsedTransaction(${signature.slice(0, 8)})`,
    );
  }

  // ------------------------------------------------------------------------
  // BUY parsing
  // ------------------------------------------------------------------------

  private async parseBuyEvents(
    signatures: readonly ConfirmedSignatureInfo[],
    mint: string,
    t0BlockTime: number,
  ): Promise<BuyEvent[]> {
    const parsed = await mapInBatches(
      signatures,
      (sig) => this.getParsedTransaction(sig.signature),
      {
        batchSize: this.config.rpc.batchSize,
        delayMs: this.config.rpc.batchDelayMs,
        onProgress: (done, total) => {
          if (done === total || done % (this.config.rpc.batchSize * 10) === 0) {
            logger.debug(`[parse] fetched ${done}/${total} transactions`);
          }
        },
      },
    );

    const events: BuyEvent[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const tx = parsed[i];
      const sig = signatures[i];
      if (!tx || !sig) {
        continue;
      }
      try {
        events.push(...extractBuysFromTransaction(tx, sig.signature, mint, t0BlockTime));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.debug(`[parse] skipped ${sig.signature.slice(0, 8)}: ${reason}`);
      }
    }
    return events;
  }

  // ------------------------------------------------------------------------
  // Aggregation, cabal detection, ranking
  // ------------------------------------------------------------------------

  private aggregateByWallet(events: readonly BuyEvent[]): AggregatedBuyer[] {
    const byWallet = new Map<string, AggregatedBuyer>();
    for (const ev of events) {
      const existing = byWallet.get(ev.wallet);
      if (!existing) {
        byWallet.set(ev.wallet, {
          wallet: ev.wallet,
          totalSolSpent: ev.solSpent,
          buyCount: 1,
          firstBuy: ev,
          dexes: [ev.dex],
          firstSlot: ev.slot,
          isCabal: false,
          cabalReasons: [],
        });
        continue;
      }
      existing.totalSolSpent += ev.solSpent;
      existing.buyCount += 1;
      if (!existing.dexes.includes(ev.dex)) {
        existing.dexes.push(ev.dex);
      }
      // Keep the earliest buy as the "firstBuy".
      if (
        ev.blockTime < existing.firstBuy.blockTime ||
        (ev.blockTime === existing.firstBuy.blockTime && ev.slot < existing.firstBuy.slot)
      ) {
        existing.firstBuy = ev;
        existing.firstSlot = ev.slot;
      }
    }
    return [...byWallet.values()];
  }

  /**
   * Flag same-block (same slot) clusters of >CABAL_MIN_WALLETS wallets buying
   * similar SOL amounts near t0 — the classic dev/cabal bundling fingerprint.
   */
  private flagCabalBundles(buyers: readonly AggregatedBuyer[], t0BlockTime: number): void {
    const { minWallets, similarityTolerance, maxSeconds } = this.config.cabal;

    const bySlot = new Map<number, AggregatedBuyer[]>();
    for (const buyer of buyers) {
      const withinZone = maxSeconds <= 0 || buyer.firstBuy.blockTime - t0BlockTime <= maxSeconds;
      if (!withinZone) {
        continue;
      }
      const group = bySlot.get(buyer.firstSlot);
      if (group) {
        group.push(buyer);
      } else {
        bySlot.set(buyer.firstSlot, [buyer]);
      }
    }

    let flagged = 0;
    for (const group of bySlot.values()) {
      if (group.length <= minWallets) {
        continue;
      }
      for (const cluster of clusterBySimilarAmount(group, similarityTolerance)) {
        if (cluster.length > minWallets) {
          for (const buyer of cluster) {
            flagCabal(buyer, 'same-block-bundle');
            flagged += 1;
          }
        }
      }
    }
    if (flagged > 0) {
      logger.info(`[cabal] flagged ${flagged} wallet(s) via same-block bundling.`);
    }
  }

  /**
   * Stronger anti-cabal signal: detect wallets bankrolled by a COMMON FUNDER
   * shortly before they bought. Dev/cabal wallets are typically fresh wallets
   * funded from one source wallet right before launch — a fingerprint that
   * survives even when they deliberately vary buy sizes or spread across slots.
   *
   * For each buyer we look back over its recent signature history (bounded) for
   * an inbound SOL transfer that arrived BEFORE its first buy, and record the
   * sender as the buyer's `funder`. Buyers sharing a funder (more than
   * CABAL_MIN_WALLETS of them) are flagged.
   *
   * This is OPT-IN (config.cabal.funderDetection) because it costs extra RPC
   * calls. It is bounded by `funderMaxWallets` to cap that cost.
   */
  private async flagCommonFunders(
    buyers: readonly AggregatedBuyer[],
    t0BlockTime: number,
  ): Promise<void> {
    if (!this.config.cabal.funderDetection || buyers.length === 0) {
      return;
    }
    // Only inspect buyers near the launch (where bundling happens) and cap cost.
    const candidates = buyers
      .filter(
        (b) =>
          this.config.cabal.funderMaxSeconds <= 0 ||
          b.firstBuy.blockTime - t0BlockTime <= this.config.cabal.funderMaxSeconds,
      )
      .slice(0, this.config.cabal.funderMaxWallets);

    if (candidates.length <= this.config.cabal.minWallets) {
      return;
    }

    logger.info(
      `[cabal] common-funder scan over ${candidates.length} early buyer(s) ...`,
    );

    await mapInBatches(
      candidates,
      async (buyer) => {
        const funder = await this.findPreBuyFunder(buyer);
        if (funder) {
          buyer.funder = funder;
        }
      },
      {
        batchSize: this.config.rpc.batchSize,
        delayMs: this.config.rpc.batchDelayMs,
      },
    );

    // Group by funder and flag clusters larger than the threshold.
    const byFunder = new Map<string, AggregatedBuyer[]>();
    for (const buyer of candidates) {
      if (!buyer.funder) {
        continue;
      }
      const group = byFunder.get(buyer.funder);
      if (group) {
        group.push(buyer);
      } else {
        byFunder.set(buyer.funder, [buyer]);
      }
    }

    let flagged = 0;
    for (const group of byFunder.values()) {
      if (group.length > this.config.cabal.minWallets) {
        for (const buyer of group) {
          flagCabal(buyer, 'common-funder');
          flagged += 1;
        }
      }
    }
    if (flagged > 0) {
      logger.info(`[cabal] flagged ${flagged} wallet(s) via common funding source.`);
    }
  }

  /**
   * Find the wallet that sent SOL to `buyer` shortly before its first buy.
   * Returns the funder's base58 address, or undefined when none is found.
   */
  private async findPreBuyFunder(buyer: AggregatedBuyer): Promise<string | undefined> {
    let owner: PublicKey;
    try {
      owner = new PublicKey(buyer.wallet);
    } catch {
      return undefined;
    }

    // Pull a small slice of the wallet's history at/just before the first buy.
    const sigs = await this.rpc(
      (conn) =>
        conn.getSignaturesForAddress(
          owner,
          { before: buyer.firstBuy.signature, limit: this.config.cabal.funderLookback },
          this.finality,
        ),
      `funder:getSignaturesForAddress(${buyer.wallet.slice(0, 8)})`,
    ).catch(() => [] as Awaited<ReturnType<Connection['getSignaturesForAddress']>>);

    for (const sig of sigs) {
      if (sig.err !== null) {
        continue;
      }
      const tx = await this.getParsedTransaction(sig.signature);
      if (!tx) {
        continue;
      }
      const funder = findNativeSolSender(tx, buyer.wallet);
      if (funder) {
        return funder;
      }
    }
    return undefined;
  }

  private rankAndSplit(buyers: AggregatedBuyer[]): {
    tier1: AggregatedBuyer[];
    tier2: AggregatedBuyer[];
  } {
    const ranked = [...buyers].sort((a, b) => b.totalSolSpent - a.totalSolSpent);
    const top = ranked.slice(0, this.config.filters.topLimit);

    const tier1Max = this.config.filters.tier1MaxSeconds;
    const tier1: AggregatedBuyer[] = [];
    const tier2: AggregatedBuyer[] = [];
    for (const buyer of top) {
      if (buyer.firstBuy.relativeSeconds <= tier1Max) {
        tier1.push(buyer);
      } else {
        tier2.push(buyer);
      }
    }
    return { tier1, tier2 };
  }
}

// ==========================================================================
// Pure parsing helpers (exported for unit testing)
// ==========================================================================

type AnyInstruction = ParsedInstruction | PartiallyDecodedInstruction;

/** Mark a buyer as cabal and record the reason (de-duplicated). */
function flagCabal(buyer: AggregatedBuyer, reason: CabalReason): void {
  buyer.isCabal = true;
  if (!buyer.cabalReasons.includes(reason)) {
    buyer.cabalReasons.push(reason);
  }
}

/**
 * Return the wallet that sent native SOL to `recipient` in this transaction
 * (a simple System-program transfer / balance increase), or undefined.
 *
 * Heuristic: find the recipient's positive native-balance delta, then attribute
 * it to the signer whose balance decreased by at least that amount (minus fee).
 * This reliably catches the "one funder tops up many fresh wallets" pattern.
 */
export function findNativeSolSender(
  tx: ParsedTransactionWithMeta,
  recipient: string,
): string | undefined {
  const meta = tx.meta;
  if (!meta || meta.err !== null) {
    return undefined;
  }
  const keys = tx.transaction.message.accountKeys;
  const recipientIdx = keys.findIndex((k) => k.pubkey.toBase58() === recipient);
  if (recipientIdx < 0) {
    return undefined;
  }
  const pre = meta.preBalances[recipientIdx];
  const post = meta.postBalances[recipientIdx];
  if (typeof pre !== 'number' || typeof post !== 'number') {
    return undefined;
  }
  const received = post - pre;
  if (received <= 0) {
    return undefined; // recipient did not gain SOL here
  }

  // Find the signer whose balance dropped by ~received (allowing for fee).
  let best: { sender: string; drop: number } | undefined;
  keys.forEach((k, idx) => {
    if (idx === recipientIdx || !k.signer) {
      return;
    }
    const p = meta.preBalances[idx];
    const q = meta.postBalances[idx];
    if (typeof p !== 'number' || typeof q !== 'number') {
      return;
    }
    const drop = p - q;
    if (drop >= received && (best === undefined || drop < best.drop)) {
      best = { sender: k.pubkey.toBase58(), drop };
    }
  });
  return best?.sender;
}

/** Collect every programId referenced (top-level + inner instructions). */
export function collectProgramIds(tx: ParsedTransactionWithMeta): Set<string> {
  const ids = new Set<string>();
  const top = tx.transaction.message.instructions as AnyInstruction[];
  for (const ix of top) {
    ids.add(ix.programId.toBase58());
  }
  for (const inner of tx.meta?.innerInstructions ?? []) {
    for (const ix of inner.instructions as AnyInstruction[]) {
      ids.add(ix.programId.toBase58());
    }
  }
  return ids;
}

/**
 * Extract qualifying BUY events from a single parsed transaction.
 *
 * Detection is VENUE-AGNOSTIC and balance-delta based, so buys routed through
 * aggregators (Jupiter) or less common AMMs are still captured. A wallet is
 * treated as a buyer when ALL of the following hold:
 *  - the transaction succeeded;
 *  - the wallet is a signer (filters out pools/vaults/PDAs);
 *  - the wallet's balance of the target mint INCREASED;
 *  - the wallet's net SOL outflow (native lamports and/or WSOL) is positive.
 *
 * The set of program ids is used ONLY to (a) label the venue and (b) sanity-
 * check that this looks like a swap (touches a known DEX/aggregator or the SPL
 * token program). The `dex` label falls back to "Other DEX" when SOL→token
 * clearly happened but no known program matched, and "Unknown" otherwise.
 *
 * SOL spent is estimated as max(native outflow − fee, WSOL outflow) which
 * correctly handles both "wrap SOL then swap" and "swap pre-existing WSOL"
 * without double counting. (Rent for a freshly created ATA may add a tiny
 * over-estimate when the buyer is not the fee payer — negligible vs. 0.5 SOL.)
 */
export function extractBuysFromTransaction(
  tx: ParsedTransactionWithMeta,
  signature: string,
  targetMint: string,
  t0BlockTime: number,
): BuyEvent[] {
  const meta = tx.meta;
  if (!meta || meta.err !== null) {
    return [];
  }
  const blockTime = tx.blockTime;
  if (typeof blockTime !== 'number') {
    return [];
  }

  const programIds = collectProgramIds(tx);
  // Label the venue from known programs; may be 'Unknown'.
  const labelledDex: Dex = resolveDex(programIds);
  // A swap-like tx touches a known DEX/aggregator OR the SPL token program.
  let touchesKnownVenue = false;
  let touchesTokenProgram = false;
  for (const id of programIds) {
    if (DEX_PROGRAM_IDS.has(id) || AGGREGATOR_PROGRAM_IDS.has(id)) {
      touchesKnownVenue = true;
    }
    if (TOKEN_PROGRAM_IDS.has(id)) {
      touchesTokenProgram = true;
    }
  }
  // If nothing token-related happened at all, it cannot be a buy.
  if (!touchesKnownVenue && !touchesTokenProgram) {
    return [];
  }

  const accountKeys = tx.transaction.message.accountKeys;
  const signerSet = new Set<string>();
  const indexOfPubkey = new Map<string, number>();
  accountKeys.forEach((acc, idx) => {
    const key = acc.pubkey.toBase58();
    indexOfPubkey.set(key, idx);
    if (acc.signer) {
      signerSet.add(key);
    }
  });

  const preTokens = meta.preTokenBalances ?? [];
  const postTokens = meta.postTokenBalances ?? [];

  // Net target-token delta and net WSOL delta per owner (raw integer units).
  const targetDelta = new Map<string, bigint>();
  const wsolDelta = new Map<string, bigint>();
  accumulateTokenDeltas(preTokens, targetMint, targetDelta, wsolDelta, -1n);
  accumulateTokenDeltas(postTokens, targetMint, targetDelta, wsolDelta, 1n);

  const fee = BigInt(meta.fee ?? 0);
  const feePayer = accountKeys[0]?.pubkey.toBase58();

  const events: BuyEvent[] = [];
  for (const [owner, tokenGained] of targetDelta) {
    if (tokenGained <= 0n) {
      continue; // not a net receiver of the token
    }
    if (!signerSet.has(owner)) {
      continue; // pools/PDAs are not signers; keep only human buyers
    }

    // Native SOL outflow.
    let nativeOut = 0n;
    const idx = indexOfPubkey.get(owner);
    if (idx !== undefined) {
      const pre = meta.preBalances[idx];
      const post = meta.postBalances[idx];
      if (typeof pre === 'number' && typeof post === 'number') {
        nativeOut = BigInt(pre) - BigInt(post);
        if (owner === feePayer) {
          nativeOut -= fee; // isolate the swap cost from the network fee
        }
      }
    }
    if (nativeOut < 0n) {
      nativeOut = 0n;
    }

    // WSOL outflow (negative delta means SOL was spent).
    const wsol = wsolDelta.get(owner) ?? 0n;
    const wsolOut = wsol < 0n ? -wsol : 0n;

    const spentLamports = nativeOut > wsolOut ? nativeOut : wsolOut;
    if (spentLamports <= 0n) {
      continue; // token received but no SOL spent (airdrop/transfer) -> not a buy
    }
    const solSpent = Number(spentLamports) / LAMPORTS_PER_SOL;

    // Pick the most specific venue label we can.
    const dex: Dex = labelledDex !== 'Unknown' ? labelledDex : 'Other DEX';

    events.push({
      wallet: owner,
      signature,
      slot: tx.slot,
      blockTime,
      relativeSeconds: Math.max(0, blockTime - t0BlockTime),
      solSpent,
      dex,
    });
  }

  return events;
}

/**
 * Fold a list of token-balance snapshots into per-owner deltas. `sign` is -1
 * for the "pre" snapshot and +1 for the "post" snapshot.
 */
function accumulateTokenDeltas(
  balances: readonly TokenBalance[],
  targetMint: string,
  targetDelta: Map<string, bigint>,
  wsolDelta: Map<string, bigint>,
  sign: bigint,
): void {
  for (const bal of balances) {
    const owner = bal.owner;
    if (!owner) {
      continue;
    }
    const raw = bal.uiTokenAmount.amount;
    let amount: bigint;
    try {
      amount = BigInt(raw);
    } catch {
      continue;
    }
    const signed = amount * sign;
    if (bal.mint === targetMint) {
      targetDelta.set(owner, (targetDelta.get(owner) ?? 0n) + signed);
    } else if (bal.mint === WSOL_MINT) {
      wsolDelta.set(owner, (wsolDelta.get(owner) ?? 0n) + signed);
    }
  }
}

/**
 * Greedily cluster buyers whose SOL amounts are within `tolerance` of the
 * cluster's opening (smallest) amount. Input order is irrelevant; we sort
 * ascending first. Returns clusters (each a list of buyers).
 */
export function clusterBySimilarAmount(
  buyers: readonly AggregatedBuyer[],
  tolerance: number,
): AggregatedBuyer[][] {
  const sorted = [...buyers].sort((a, b) => a.totalSolSpent - b.totalSolSpent);
  const clusters: AggregatedBuyer[][] = [];
  let current: AggregatedBuyer[] = [];
  let ref = 0;

  for (const buyer of sorted) {
    if (current.length === 0) {
      current = [buyer];
      ref = buyer.totalSolSpent;
      continue;
    }
    const upperBound = ref * (1 + tolerance);
    if (buyer.totalSolSpent <= upperBound) {
      current.push(buyer);
    } else {
      clusters.push(current);
      current = [buyer];
      ref = buyer.totalSolSpent;
    }
  }
  if (current.length > 0) {
    clusters.push(current);
  }
  return clusters;
}
