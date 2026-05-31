/**
 * Layer 2 — Smart Money DNA cross-token correlation.
 *
 * The retroactive thesis: a wallet that repeatedly shows up as an EARLY buyer
 * across many past hype tokens carries "smart money DNA". This service folds
 * the per-token qualifying-buyer lists (from Layer 1) into one profile per
 * wallet, scores each, filters out one-offs, and ranks the strongest signals.
 *
 * Scoring (all weights configurable via env):
 *   dnaScore =
 *       appearances         * DNA_WEIGHT_APPEARANCE
 *     + tier1Count          * DNA_WEIGHT_TIER1
 *     + tier2Count          * DNA_WEIGHT_TIER2
 *     + log10(1 + totalSol) * DNA_WEIGHT_SOL      (log dampens whale dominance)
 *     - cabalAppearances    * DNA_CABAL_PENALTY   (punish dev/cabal bundlers)
 *
 * `appearances` (recurrence) is intentionally the dominant term — it is the
 * core of the DNA idea. Pure logic, no I/O, so it is trivially unit-testable.
 */
import type { AppConfig } from '../config';
import type {
  TokenAppearance,
  TokenExtraction,
  Tier,
  WalletDnaProfile,
} from '../types';

export interface CorrelationResult {
  readonly profiles: WalletDnaProfile[];
  /** Wallets meeting DNA_MIN_APPEARANCES, before TOP_LIMIT trimming. */
  readonly totalRecurringWallets: number;
}

export class CorrelationService {
  constructor(private readonly config: AppConfig) {}

  /**
   * Correlate per-token buyer lists into ranked wallet DNA profiles.
   * Tokens with no buyers are simply skipped; duplicate mints are de-duped so
   * a wallet cannot earn multiple appearances from the same token.
   */
  public correlate(extractions: readonly TokenExtraction[]): CorrelationResult {
    const tier1Max = this.config.filters.tier1MaxSeconds;
    const profiles = new Map<string, WalletDnaProfile>();
    const seenTokensPerWallet = new Map<string, Set<string>>();

    for (const extraction of extractions) {
      const mint = extraction.mint;
      const symbol = extraction.meta?.symbol;
      for (const buyer of extraction.buyers) {
        // Guard against double-counting the same wallet within the same token.
        const seen = seenTokensPerWallet.get(buyer.wallet) ?? new Set<string>();
        if (seen.has(mint)) {
          continue;
        }
        seen.add(mint);
        seenTokensPerWallet.set(buyer.wallet, seen);

        const tier: Tier =
          buyer.firstBuy.relativeSeconds <= tier1Max ? 'TIER_1' : 'TIER_2';
        const appearance: TokenAppearance = {
          mint,
          symbol,
          tier,
          solSpent: buyer.totalSolSpent,
          relativeSeconds: buyer.firstBuy.relativeSeconds,
          isCabal: buyer.isCabal,
        };

        const profile = profiles.get(buyer.wallet);
        if (!profile) {
          profiles.set(buyer.wallet, {
            wallet: buyer.wallet,
            appearances: 1,
            tokens: [appearance],
            tier1Count: tier === 'TIER_1' ? 1 : 0,
            tier2Count: tier === 'TIER_2' ? 1 : 0,
            totalSolSpent: buyer.totalSolSpent,
            avgSolPerToken: buyer.totalSolSpent,
            cabalAppearances: buyer.isCabal ? 1 : 0,
            dnaScore: 0,
          });
          continue;
        }
        profile.appearances += 1;
        profile.tokens.push(appearance);
        if (tier === 'TIER_1') {
          profile.tier1Count += 1;
        } else {
          profile.tier2Count += 1;
        }
        profile.totalSolSpent += buyer.totalSolSpent;
        if (buyer.isCabal) {
          profile.cabalAppearances += 1;
        }
      }
    }

    // Finalise derived fields + score.
    const all = [...profiles.values()];
    for (const profile of all) {
      profile.avgSolPerToken =
        profile.appearances > 0 ? profile.totalSolSpent / profile.appearances : 0;
      profile.dnaScore = this.computeScore(profile);
    }

    const recurring = all.filter((p) => p.appearances >= this.config.dna.minAppearances);
    recurring.sort((a, b) => {
      if (b.dnaScore !== a.dnaScore) {
        return b.dnaScore - a.dnaScore;
      }
      // Tie-breakers: more appearances, then more SOL.
      if (b.appearances !== a.appearances) {
        return b.appearances - a.appearances;
      }
      return b.totalSolSpent - a.totalSolSpent;
    });

    return {
      profiles: recurring.slice(0, this.config.dna.topLimit),
      totalRecurringWallets: recurring.length,
    };
  }

  private computeScore(profile: WalletDnaProfile): number {
    const w = this.config.dna;
    const solTerm = Math.log10(1 + Math.max(0, profile.totalSolSpent)) * w.weightSol;
    const score =
      profile.appearances * w.weightAppearance +
      profile.tier1Count * w.weightTier1 +
      profile.tier2Count * w.weightTier2 +
      solTerm -
      profile.cabalAppearances * w.cabalPenalty;
    // Round to 2 decimals for stable, readable output.
    return Math.round(score * 100) / 100;
  }
}
