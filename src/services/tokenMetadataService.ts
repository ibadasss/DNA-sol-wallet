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
    const url = `https://tokens.jup.ag/token/${mint}`;
    const { data } = await axios.get<JupiterToken | null>(url, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { Accept: 'application/json' },
      // Jupiter returns 404 for unknown mints; treat as "no metadata".
      validateStatus: (s) => (s >= 200 && s < 300) || s === 404,
    });
    if (!data || typeof data !== 'object') {
      return { mint, symbol: undefined, name: undefined };
    }
    const symbol = typeof data.symbol === 'string' && data.symbol.trim() !== '' ? data.symbol.trim() : undefined;
    const name = typeof data.name === 'string' && data.name.trim() !== '' ? data.name.trim() : undefined;
    return { mint, symbol, name };
  }
}

interface JupiterToken {
  address?: string;
  symbol?: string;
  name?: string;
  decimals?: number;
}
