/**
 * Centralised, validated configuration loaded from environment variables.
 *
 * Importing this module triggers `.env` loading and validation exactly once.
 * If a required value is missing or malformed, a `ConfigError` is thrown so the
 * process fails fast at startup instead of midway through an expensive scan.
 */
import * as dotenv from 'dotenv';
import type { Commitment } from '@solana/web3.js';

dotenv.config();

/** Thrown when configuration is missing or invalid. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type PriceProvider = 'jupiter' | 'coingecko';
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface AppConfig {
  readonly solana: {
    readonly rpcUrl: string;
    readonly fallbackRpcUrl: string | undefined;
    readonly commitment: Commitment;
  };
  readonly telegram: {
    readonly botToken: string | undefined;
    readonly chatId: string | undefined;
    readonly disablePreview: boolean;
  };
  readonly price: {
    readonly providers: readonly PriceProvider[];
    readonly coingeckoApiKey: string | undefined;
  };
  readonly filters: {
    readonly minBuySol: number;
    readonly windowMinutes: number;
    readonly tier1MaxSeconds: number;
    readonly topLimit: number;
  };
  readonly cabal: {
    readonly minWallets: number;
    readonly similarityTolerance: number;
    readonly maxSeconds: number;
    /** Enable common-funding-source detection (extra RPC cost). */
    readonly funderDetection: boolean;
    /** Only inspect buyers within this many seconds of t0 for funders (0 = all). */
    readonly funderMaxSeconds: number;
    /** Cap on how many early buyers to run funder lookups for. */
    readonly funderMaxWallets: number;
    /** How many of each wallet's prior signatures to scan for a funder. */
    readonly funderLookback: number;
  };
  readonly dna: {
    /** Minimum number of distinct tokens a wallet must appear in to count as DNA. */
    readonly minAppearances: number;
    /** How many top-scored wallets to send. */
    readonly topLimit: number;
    /** Scoring weights (see correlationService for the formula). */
    readonly weightAppearance: number;
    readonly weightTier1: number;
    readonly weightTier2: number;
    readonly weightSol: number;
    readonly cabalPenalty: number;
    /** Delay between per-token extractions to be gentle on the RPC (ms). */
    readonly tokenDelayMs: number;
  };
  readonly rpc: {
    readonly batchSize: number;
    readonly batchDelayMs: number;
    readonly maxRetries: number;
    readonly backoffBaseMs: number;
    readonly backoffMaxMs: number;
    readonly maxSignaturePages: number;
  };
  readonly logLevel: LogLevel;
}

// --------------------------------------------------------------------------
// Parsing helpers
// --------------------------------------------------------------------------

function requireString(key: string): string {
  const value = process.env[key];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError(`Missing required environment variable: ${key}`);
  }
  return value.trim();
}

function optionalString(key: string): string | undefined {
  const value = process.env[key];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseNumber(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`Environment variable ${key} must be a number, got "${raw}"`);
  }
  return value;
}

function parsePositiveInt(key: string, fallback: number): number {
  const value = parseNumber(key, fallback);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`Environment variable ${key} must be a positive integer, got "${value}"`);
  }
  return value;
}

function parseBoolean(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'y', 'on'].includes(raw.trim().toLowerCase());
}

function parseCommitment(): Commitment {
  const raw = (process.env['SOLANA_COMMITMENT'] ?? 'confirmed').trim().toLowerCase();
  const allowed: readonly Commitment[] = ['processed', 'confirmed', 'finalized'];
  if (!allowed.includes(raw as Commitment)) {
    throw new ConfigError(
      `SOLANA_COMMITMENT must be one of ${allowed.join(', ')}, got "${raw}"`,
    );
  }
  return raw as Commitment;
}

function parsePriceProviders(): readonly PriceProvider[] {
  const raw = (process.env['PRICE_PROVIDERS'] ?? 'jupiter,coingecko').trim();
  const valid: readonly PriceProvider[] = ['jupiter', 'coingecko'];
  const providers = raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p): p is PriceProvider => valid.includes(p as PriceProvider));
  if (providers.length === 0) {
    throw new ConfigError(
      `PRICE_PROVIDERS must contain at least one of: ${valid.join(', ')}`,
    );
  }
  return providers;
}

function parseLogLevel(): LogLevel {
  const raw = (process.env['LOG_LEVEL'] ?? 'info').trim().toLowerCase();
  const allowed: readonly LogLevel[] = ['error', 'warn', 'info', 'debug'];
  return (allowed.includes(raw as LogLevel) ? raw : 'info') as LogLevel;
}

// --------------------------------------------------------------------------
// Build & freeze the config
// --------------------------------------------------------------------------

function buildConfig(): AppConfig {
  const minBuySol = parseNumber('MIN_BUY_SOL', 0.5);
  if (minBuySol < 0) {
    throw new ConfigError('MIN_BUY_SOL cannot be negative');
  }

  const similarityTolerance = parseNumber('CABAL_SIMILARITY_TOLERANCE', 0.15);
  if (similarityTolerance < 0 || similarityTolerance > 1) {
    throw new ConfigError('CABAL_SIMILARITY_TOLERANCE must be between 0 and 1');
  }

  return Object.freeze({
    solana: {
      rpcUrl: requireString('SOLANA_RPC_URL'),
      fallbackRpcUrl: optionalString('SOLANA_RPC_FALLBACK_URL'),
      commitment: parseCommitment(),
    },
    telegram: {
      // Optional at load time so live extraction can be tested with --dry-run
      // using only SOLANA_RPC_URL. Presence is enforced by TelegramService
      // when an actual send is attempted.
      botToken: optionalString('TELEGRAM_BOT_TOKEN'),
      chatId: optionalString('TELEGRAM_CHAT_ID'),
      disablePreview: parseBoolean('TELEGRAM_DISABLE_PREVIEW', true),
    },
    price: {
      providers: parsePriceProviders(),
      coingeckoApiKey: optionalString('COINGECKO_API_KEY'),
    },
    filters: {
      minBuySol,
      windowMinutes: parseNumber('WINDOW_MINUTES', 15),
      tier1MaxSeconds: parseNumber('TIER1_MAX_SECONDS', 10),
      topLimit: parsePositiveInt('TOP_LIMIT', 20),
    },
    cabal: {
      minWallets: parsePositiveInt('CABAL_MIN_WALLETS', 3),
      similarityTolerance,
      maxSeconds: parseNumber('CABAL_MAX_SECONDS', 2),
      funderDetection: parseBoolean('CABAL_FUNDER_DETECTION', false),
      funderMaxSeconds: parseNumber('CABAL_FUNDER_MAX_SECONDS', 60),
      funderMaxWallets: parsePositiveInt('CABAL_FUNDER_MAX_WALLETS', 40),
      funderLookback: parsePositiveInt('CABAL_FUNDER_LOOKBACK', 10),
    },
    dna: {
      minAppearances: parsePositiveInt('DNA_MIN_APPEARANCES', 2),
      topLimit: parsePositiveInt('DNA_TOP_LIMIT', 25),
      weightAppearance: parseNumber('DNA_WEIGHT_APPEARANCE', 10),
      weightTier1: parseNumber('DNA_WEIGHT_TIER1', 3),
      weightTier2: parseNumber('DNA_WEIGHT_TIER2', 2),
      weightSol: parseNumber('DNA_WEIGHT_SOL', 1.5),
      cabalPenalty: parseNumber('DNA_CABAL_PENALTY', 5),
      tokenDelayMs: parseNumber('DNA_TOKEN_DELAY_MS', 1000),
    },
    rpc: {
      batchSize: parsePositiveInt('RPC_BATCH_SIZE', 8),
      batchDelayMs: parseNumber('RPC_BATCH_DELAY_MS', 250),
      maxRetries: parsePositiveInt('RPC_MAX_RETRIES', 6),
      backoffBaseMs: parseNumber('RPC_BACKOFF_BASE_MS', 500),
      backoffMaxMs: parseNumber('RPC_BACKOFF_MAX_MS', 15000),
      maxSignaturePages: parsePositiveInt('MAX_SIGNATURE_PAGES', 60),
    },
    logLevel: parseLogLevel(),
  });
}

/**
 * Validate and return the configuration. Kept as a function so tests (or the
 * CLI's --help path) can decide when validation runs rather than at import.
 */
let cached: AppConfig | undefined;
export function loadConfig(): AppConfig {
  if (cached === undefined) {
    cached = buildConfig();
  }
  return cached;
}
