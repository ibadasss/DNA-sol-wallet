/**
 * Token identity resolver (symbol / name) to make reports human-readable.
 *
 * Strategy: query Jupiter's public token metadata endpoint per mint. Results
 * are cached in-memory for the process lifetime. Failures degrade GRACEFULLY —
 * a missing/erroring lookup simply returns `undefined` fields, and callers fall
 * back to a shortened mint. Metadata is "nice to have", never load-bearing.
 */
import axios from 'axios';
import type { AppConfig } from '../config';
import type { TokenMeta } from '../types';
import { retryWithBackoff } from '../utils/async';
import { logger } from '../utils/logger';

const REQUEST_TIMEOUT_MS = 8_000;

export class TokenMetadataService {
  private readonly cache = new Map<string, TokenMeta>();

  constructor(private readonly config: AppConfig) {}

  /** Resolve one mint's identity. Never throws; returns symbol/name undefined on failure. */
  public async resolve(mint: string): Promise<TokenMeta> {
    const cached = this.cache.get(mint);
    if (cached) {
      return cached;
    }
    let meta: TokenMeta = { mint, symbol: undefined, name: undefined };
    try {
      meta = await retryWithBackoff(() => this.fetchJupiter(mint), {
        maxRetries: 2,
        baseMs: this.config.rpc.backoffBaseMs,
        maxMs: this.config.rpc.backoffMaxMs,
        label: `tokenmeta:${mint.slice(0, 8)}`,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.debug(`[tokenmeta] ${mint.slice(0, 8)} unresolved: ${reason}`);
    }
    this.cache.set(mint, meta);
    return meta;
  }

  /** Resolve many mints, de-duplicated, with graceful per-mint failure. */
  public async resolveMany(mints: readonly string[]): Promise<Map<string, TokenMeta>> {
    const unique = [...new Set(mints)];
    const out = new Map<string, TokenMeta>();
    await Promise.all(
      unique.map(async (mint) => {
        out.set(mint, await this.resolve(mint));
      }),
    );
    return out;
  }

  private async fetchJupiter(mint: string): Promise<TokenMeta> {
    // Jupiter Token API V2 search (free tier on lite-api). Returns an array of
    // matches; we take the entry whose id equals the mint (or the first).
    const url = `https://lite-api.jup.ag/tokens/v2/search?query=${mint}`;
    const { data } = await axios.get<JupiterToken[] | null>(url, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { Accept: 'application/json' },
      validateStatus: (s) => (s >= 200 && s < 300) || s === 404,
    });
    if (!Array.isArray(data) || data.length === 0) {
      return { mint, symbol: undefined, name: undefined };
    }
    const match = data.find((t) => t?.id === mint) ?? data[0];
    if (!match || typeof match !== 'object') {
      return { mint, symbol: undefined, name: undefined };
    }
    const symbol =
      typeof match.symbol === 'string' && match.symbol.trim() !== ''
        ? match.symbol.trim()
        : undefined;
    const name =
      typeof match.name === 'string' && match.name.trim() !== ''
        ? match.name.trim()
        : undefined;
    return { mint, symbol, name };
  }
}

interface JupiterToken {
  id?: string;
  symbol?: string;
  name?: string;
  decimals?: number;
}
