/**
 * SOL -> USD spot price feed.
 *
 * Tries each configured provider in order (default: Jupiter, then Coingecko),
 * with retry + backoff per provider. The first success wins. The result is
 * cached for a short TTL so a single bot run never hammers the price API.
 */
import axios, { AxiosError } from 'axios';
import type { AppConfig, PriceProvider } from '../config';
import { WSOL_MINT } from '../constants/programs';
import { retryWithBackoff } from '../utils/async';
import { logger } from '../utils/logger';

const PRICE_CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface SolPrice {
  readonly usd: number;
  readonly source: PriceProvider;
}

export class PriceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceError';
  }
}

interface CacheEntry {
  readonly value: SolPrice;
  readonly expiresAt: number;
}

export class PriceService {
  private cache: CacheEntry | undefined;

  constructor(private readonly config: AppConfig) {}

  /**
   * Return the current SOL price in USD. Falls through configured providers.
   * @throws {PriceError} when every provider fails.
   */
  public async getSolPriceUsd(): Promise<SolPrice> {
    if (this.cache && this.cache.expiresAt > Date.now()) {
      return this.cache.value;
    }

    const errors: string[] = [];
    for (const provider of this.config.price.providers) {
      try {
        const usd = await this.fetchFromProvider(provider);
        if (Number.isFinite(usd) && usd > 0) {
          const value: SolPrice = { usd, source: provider };
          this.cache = { value, expiresAt: Date.now() + PRICE_CACHE_TTL_MS };
          logger.info(`[price] SOL = $${usd.toFixed(2)} (source: ${provider})`);
          return value;
        }
        errors.push(`${provider}: returned non-positive price`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        errors.push(`${provider}: ${reason}`);
        logger.warn(`[price] provider "${provider}" failed: ${reason}`);
      }
    }

    throw new PriceError(
      `All price providers failed -> ${errors.join(' | ')}`,
    );
  }

  private fetchFromProvider(provider: PriceProvider): Promise<number> {
    const backoff = {
      maxRetries: this.config.rpc.maxRetries,
      baseMs: this.config.rpc.backoffBaseMs,
      maxMs: this.config.rpc.backoffMaxMs,
      label: `price:${provider}`,
    };
    switch (provider) {
      case 'jupiter':
        return retryWithBackoff(() => this.fetchJupiter(), backoff);
      case 'coingecko':
        return retryWithBackoff(() => this.fetchCoingecko(), backoff);
      default: {
        // Exhaustiveness guard.
        const never: never = provider;
        return Promise.reject(new PriceError(`Unknown price provider: ${String(never)}`));
      }
    }
  }

  private async fetchJupiter(): Promise<number> {
    // Jupiter Price API V3 (free tier on lite-api). Shape:
    //   { "<mint>": { "usdPrice": 82.5, "decimals": 9, ... } }
    const url = `https://lite-api.jup.ag/price/v3?ids=${WSOL_MINT}`;
    try {
      const { data } = await axios.get<JupiterPriceResponse>(url, {
        timeout: REQUEST_TIMEOUT_MS,
        headers: { Accept: 'application/json' },
      });
      const raw = data?.[WSOL_MINT]?.usdPrice;
      const price = typeof raw === 'string' ? Number(raw) : raw;
      if (typeof price !== 'number' || !Number.isFinite(price)) {
        throw new PriceError('Jupiter response missing a numeric usdPrice');
      }
      return price;
    } catch (error) {
      throw toReadableHttpError('Jupiter', error);
    }
  }

  private async fetchCoingecko(): Promise<number> {
    const apiKey = this.config.price.coingeckoApiKey;
    const base = apiKey
      ? 'https://pro-api.coingecko.com/api/v3'
      : 'https://api.coingecko.com/api/v3';
    const url = `${base}/simple/price?ids=solana&vs_currencies=usd`;
    try {
      const { data } = await axios.get<CoingeckoPriceResponse>(url, {
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { 'x-cg-pro-api-key': apiKey } : {}),
        },
      });
      const price = data?.solana?.usd;
      if (typeof price !== 'number' || !Number.isFinite(price)) {
        throw new PriceError('Coingecko response missing solana.usd');
      }
      return price;
    } catch (error) {
      throw toReadableHttpError('Coingecko', error);
    }
  }
}

// --------------------------------------------------------------------------
// Provider response shapes
// --------------------------------------------------------------------------

/** Jupiter Price API V3 response: keyed by mint -> { usdPrice, ... }. */
type JupiterPriceResponse = Record<
  string,
  { usdPrice?: string | number; decimals?: number } | undefined
>;

interface CoingeckoPriceResponse {
  solana?: { usd?: number };
}

/** Turn an Axios error into a concise, retry-classifiable Error. */
function toReadableHttpError(provider: string, error: unknown): Error {
  if (axios.isAxiosError(error)) {
    const ax = error as AxiosError;
    const status = ax.response?.status;
    const statusText = ax.response?.statusText ?? '';
    const code = ax.code ?? '';
    return new PriceError(
      `${provider} HTTP error ${status ?? ''} ${statusText} ${code}`.trim(),
    );
  }
  return error instanceof Error ? error : new PriceError(`${provider}: ${String(error)}`);
}
