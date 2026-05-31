#!/usr/bin/env node
/**
 * DNA Sol Wallet — Layer 1 entry point.
 *
 * Usage:
 *   dna-sol-wallet <MINT_ADDRESS> [options]
 *
 * Options:
 *   --minutes <n>     Window length since LP creation (default: WINDOW_MINUTES env / 15)
 *   --start <unix>    Explicit t0 (unix seconds). Skips on-chain LP discovery.
 *   --min-buy <sol>   Override MIN_BUY_SOL for this run.
 *   --dry-run         Print the report to the console; do NOT send to Telegram.
 *   --log <level>     error | warn | info | debug
 *   -h, --help        Show this help and exit.
 *
 * Examples:
 *   dna-sol-wallet 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr
 *   dna-sol-wallet <MINT> --minutes 30 --min-buy 1 --dry-run
 */
import { loadConfig, ConfigError, type AppConfig } from './config';
import { PriceService } from './services/priceService';
import { SolanaService } from './services/solanaService';
import { TelegramService } from './services/telegramService';
import { buildReportMessage } from './services/telegramService';
import { TokenMetadataService } from './services/tokenMetadataService';
import type { ExtractionInput, ReportData } from './types';
import { logger, setLogLevel } from './utils/logger';

interface CliArgs {
  mint: string | undefined;
  minutes: number | undefined;
  start: number | undefined;
  minBuy: number | undefined;
  funderDetection: boolean;
  dryRun: boolean;
  logLevel: string | undefined;
  help: boolean;
}

const HELP_TEXT = `
DNA Sol Wallet — Historical Early Buyers (Layer 1)

Usage:
  dna-sol-wallet <MINT_ADDRESS> [options]

Options:
  --minutes <n>     Window length since LP creation (default env WINDOW_MINUTES, 15)
  --start <unix>    Explicit t0 (unix seconds); skips on-chain LP discovery
  --min-buy <sol>   Override MIN_BUY_SOL for this run
  --funder-detection  Enable common-funding-source cabal detection (extra RPC cost)
  --dry-run         Print the report to console instead of sending to Telegram
  --log <level>     Log level: error | warn | info | debug
  -h, --help        Show this help

Example:
  dna-sol-wallet 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr --minutes 15
`;

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    mint: undefined,
    minutes: undefined,
    start: undefined,
    minBuy: undefined,
    funderDetection: false,
    dryRun: false,
    logLevel: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    switch (token) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--funder-detection':
        args.funderDetection = true;
        break;
      case '--minutes':
        args.minutes = readNumberFlag(argv, (i += 1), token);
        break;
      case '--start':
        args.start = readNumberFlag(argv, (i += 1), token);
        break;
      case '--min-buy':
        args.minBuy = readNumberFlag(argv, (i += 1), token);
        break;
      case '--log':
        args.logLevel = argv[(i += 1)];
        break;
      default:
        if (token.startsWith('-')) {
          throw new CliUsageError(`Unknown option: ${token}`);
        }
        if (args.mint === undefined) {
          args.mint = token;
        } else {
          throw new CliUsageError(`Unexpected positional argument: ${token}`);
        }
    }
  }
  return args;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function readNumberFlag(argv: readonly string[], index: number, flag: string): number {
  const raw = argv[index];
  if (raw === undefined) {
    throw new CliUsageError(`Option ${flag} requires a value.`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new CliUsageError(`Option ${flag} expects a number, got "${raw}".`);
  }
  return value;
}

async function run(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return;
  }
  if (args.logLevel) {
    setLogLevel(normaliseLogLevel(args.logLevel));
  }
  if (!args.mint) {
    throw new CliUsageError('Missing required <MINT_ADDRESS> argument. Use --help.');
  }

  const config = loadConfig();
  setLogLevel(args.logLevel ? normaliseLogLevel(args.logLevel) : config.logLevel);

  const windowMinutes = args.minutes ?? config.filters.windowMinutes;
  const effectiveConfig = applyOverrides(config, args.minBuy, args.funderDetection);

  const input: ExtractionInput = {
    mint: args.mint,
    windowSeconds: Math.round(windowMinutes * 60),
    ...(args.start !== undefined ? { startTimeOverride: args.start } : {}),
  };

  logger.info('========================================================');
  logger.info(' DNA SOL WALLET — Layer 1: Historical Early Buyers');
  logger.info('========================================================');
  logger.info(`Mint        : ${input.mint}`);
  logger.info(`Window      : ${windowMinutes} minutes`);
  logger.info(`Min buy     : ${effectiveConfig.filters.minBuySol} SOL`);
  logger.info(`Tier-1 edge : 0-${effectiveConfig.filters.tier1MaxSeconds}s`);
  logger.info(`Top limit   : ${effectiveConfig.filters.topLimit}`);
  logger.info(`Cabal funder: ${effectiveConfig.cabal.funderDetection ? 'ON' : 'off'}`);
  logger.info(`Mode        : ${args.dryRun ? 'DRY RUN (console)' : 'LIVE (Telegram)'}`);

  // Pre-flight: in LIVE mode, fail fast on missing Telegram creds BEFORE the
  // (potentially long) on-chain scan, so the user isn't surprised at the end.
  if (!args.dryRun) {
    assertTelegramConfigured(effectiveConfig);
  }

  // 1. Fetch SOL price, token metadata, and extract buyers concurrently.
  const solana = new SolanaService(effectiveConfig);
  const price = new PriceService(effectiveConfig);
  const tokenMeta = new TokenMetadataService(effectiveConfig);

  const [extraction, solPrice, meta] = await Promise.all([
    solana.extractEarlyBuyers(input),
    price.getSolPriceUsd(),
    tokenMeta.resolve(input.mint),
  ]);

  const report: ReportData = {
    mint: input.mint,
    tokenMeta: meta,
    solPriceUsd: solPrice.usd,
    priceSource: solPrice.source,
    minBuySol: effectiveConfig.filters.minBuySol,
    windowSeconds: input.windowSeconds,
    tier1MaxSeconds: effectiveConfig.filters.tier1MaxSeconds,
    t0BlockTime: extraction.lp.t0BlockTime,
    t0Dex: extraction.lp.dex,
    tier1: extraction.tier1,
    tier2: extraction.tier2,
    totalQualifyingWallets: extraction.totalQualifyingWallets,
    generatedAt: Math.floor(Date.now() / 1000),
  };

  logger.info(
    `[done] scanned ${extraction.scannedTransactions} tx · ` +
      `Tier1=${report.tier1.length} Tier2=${report.tier2.length} ` +
      `(of ${report.totalQualifyingWallets} qualifying wallets)`,
  );

  if (args.dryRun) {
    // Print the exact message that WOULD be sent.
    process.stdout.write(`\n${buildReportMessage(report)}\n`);
    return;
  }

  const telegram = new TelegramService(effectiveConfig);
  await telegram.sendReport(report);
  logger.info('[telegram] report delivered ✅');
}

/** Throw a clear usage error when LIVE mode is requested without Telegram creds. */
function assertTelegramConfigured(config: AppConfig): void {
  const { botToken, chatId } = config.telegram;
  if (!botToken || !chatId) {
    const missing = [
      !botToken ? 'TELEGRAM_BOT_TOKEN' : null,
      !chatId ? 'TELEGRAM_CHAT_ID' : null,
    ]
      .filter(Boolean)
      .join(', ');
    throw new CliUsageError(
      `LIVE mode needs Telegram credentials (missing ${missing}). ` +
        `Add them to .env, or pass --dry-run to print the report to the console instead.`,
    );
  }
}

/** Build a shallow-overridden config without mutating the cached singleton. */
function applyOverrides(
  config: AppConfig,
  minBuy: number | undefined,
  funderDetection: boolean,
): AppConfig {
  let next = config;
  if (minBuy !== undefined) {
    if (minBuy < 0) {
      throw new CliUsageError('--min-buy cannot be negative.');
    }
    next = { ...next, filters: { ...next.filters, minBuySol: minBuy } };
  }
  if (funderDetection) {
    next = { ...next, cabal: { ...next.cabal, funderDetection: true } };
  }
  return next;
}

function normaliseLogLevel(level: string): 'error' | 'warn' | 'info' | 'debug' {
  const lower = level.toLowerCase();
  if (lower === 'error' || lower === 'warn' || lower === 'info' || lower === 'debug') {
    return lower;
  }
  return 'info';
}

// --------------------------------------------------------------------------
// Bootstrap with strict, categorised error handling
// --------------------------------------------------------------------------

run()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    if (error instanceof CliUsageError) {
      logger.error(`Usage error: ${error.message}`);
      process.stdout.write(`${HELP_TEXT}\n`);
      process.exit(2);
    }
    if (error instanceof ConfigError) {
      logger.error(`Configuration error: ${error.message}`);
      logger.error('Did you copy .env.example to .env and fill it in?');
      process.exit(3);
    }
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.error(`Fatal: ${message}`);
    if (stack) {
      logger.debug(stack);
    }
    process.exit(1);
  });

// Guard against unhandled async faults escaping the pipeline.
process.on('unhandledRejection', (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  logger.error(`Unhandled rejection: ${message}`);
  process.exit(1);
});
