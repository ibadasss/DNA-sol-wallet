#!/usr/bin/env node
/**
 * DNA Sol Wallet — Layer 2 entry point (cross-token Smart Money DNA).
 *
 * Runs the Layer 1 early-buyer extraction over MANY past hype tokens, then
 * correlates the results to surface wallets that are *repeatedly* early —
 * the "smart money DNA" — and pushes a ranked leaderboard to Telegram.
 *
 * Usage:
 *   dna-scan <MINT_1> <MINT_2> ... [options]
 *   dna-scan --file tokens.txt [options]
 *
 * tokens.txt format (one per line; blank lines and # comments ignored):
 *   <MINT>
 *   <MINT>,<startUnixSeconds>      # optional explicit t0 for that token
 *
 * Options:
 *   --file <path>     Read token mints from a file (one per line)
 *   --minutes <n>     Window length since LP creation (default 15)
 *   --min-buy <sol>   Override MIN_BUY_SOL for this run
 *   --dry-run         Print the leaderboard to console; do NOT send to Telegram
 *   --log <level>     error | warn | info | debug
 *   -h, --help        Show this help
 */
import { readFileSync } from 'node:fs';
import { ConfigError, loadConfig, type AppConfig, type LogLevel } from './config';
import { CorrelationService } from './services/correlationService';
import { PriceService } from './services/priceService';
import { SolanaService } from './services/solanaService';
import { TelegramService, buildDnaReportMessage } from './services/telegramService';
import { TokenMetadataService } from './services/tokenMetadataService';
import type { DnaReport, ExtractionInput, TokenExtraction } from './types';
import { sleep } from './utils/async';
import { logger, setLogLevel } from './utils/logger';

interface TokenSpec {
  readonly mint: string;
  readonly start: number | undefined;
}

interface CliArgs {
  mints: string[];
  file: string | undefined;
  minutes: number | undefined;
  minBuy: number | undefined;
  funderDetection: boolean;
  dryRun: boolean;
  logLevel: string | undefined;
  help: boolean;
}

const HELP_TEXT = `
DNA Sol Wallet — Smart Money DNA leaderboard (Layer 2)

Usage:
  dna-scan <MINT_1> <MINT_2> ... [options]
  dna-scan --file tokens.txt [options]

tokens.txt: one mint per line; "MINT,startUnix" to pin t0; # comments allowed.

Options:
  --file <path>     Read token mints from a file
  --minutes <n>     Window length since LP creation (default env WINDOW_MINUTES, 15)
  --min-buy <sol>   Override MIN_BUY_SOL for this run
  --funder-detection  Enable common-funding-source cabal detection (extra RPC cost)
  --dry-run         Print the leaderboard to console instead of Telegram
  --log <level>     Log level: error | warn | info | debug
  -h, --help        Show this help

Example:
  dna-scan MINT_A MINT_B MINT_C --minutes 15 --dry-run
`;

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

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    mints: [],
    file: undefined,
    minutes: undefined,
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
      case '--file':
        args.file = argv[(i += 1)];
        if (args.file === undefined) {
          throw new CliUsageError('Option --file requires a path.');
        }
        break;
      case '--minutes':
        args.minutes = readNumberFlag(argv, (i += 1), token);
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
        args.mints.push(token);
    }
  }
  return args;
}

function parseTokenLine(line: string): TokenSpec | undefined {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) {
    return undefined;
  }
  const [mintRaw, startRaw] = trimmed.split(',').map((p) => p.trim());
  if (mintRaw === undefined || mintRaw === '') {
    return undefined;
  }
  let start: number | undefined;
  if (startRaw !== undefined && startRaw !== '') {
    const value = Number(startRaw);
    if (!Number.isFinite(value)) {
      throw new CliUsageError(`Invalid start time "${startRaw}" for mint ${mintRaw}.`);
    }
    start = value;
  }
  return { mint: mintRaw, start };
}

function collectTokenSpecs(args: CliArgs): TokenSpec[] {
  const specs: TokenSpec[] = [];
  const seen = new Set<string>();

  const pushUnique = (spec: TokenSpec): void => {
    if (!seen.has(spec.mint)) {
      seen.add(spec.mint);
      specs.push(spec);
    }
  };

  for (const mint of args.mints) {
    pushUnique({ mint, start: undefined });
  }

  if (args.file !== undefined) {
    let content: string;
    try {
      content = readFileSync(args.file, 'utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CliUsageError(`Could not read --file "${args.file}": ${reason}`);
    }
    for (const line of content.split(/\r?\n/)) {
      const spec = parseTokenLine(line);
      if (spec) {
        pushUnique(spec);
      }
    }
  }

  return specs;
}

function normaliseLogLevel(level: string): LogLevel {
  const lower = level.toLowerCase();
  if (lower === 'error' || lower === 'warn' || lower === 'info' || lower === 'debug') {
    return lower;
  }
  return 'info';
}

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
        `Add them to .env, or pass --dry-run to print the leaderboard to the console instead.`,
    );
  }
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

  const specs = collectTokenSpecs(args);
  if (specs.length === 0) {
    throw new CliUsageError('No token mints provided. Pass mints as args or use --file.');
  }
  if (specs.length < 2) {
    logger.warn(
      '[dna] Only 1 token supplied — cross-token correlation needs at least 2 ' +
        'to be meaningful. Continuing anyway.',
    );
  }

  const baseConfig = loadConfig();
  setLogLevel(args.logLevel ? normaliseLogLevel(args.logLevel) : baseConfig.logLevel);
  const config = applyOverrides(baseConfig, args.minBuy, args.funderDetection);

  const windowMinutes = args.minutes ?? config.filters.windowMinutes;
  const windowSeconds = Math.round(windowMinutes * 60);

  logger.info('========================================================');
  logger.info(' DNA SOL WALLET — Layer 2: Smart Money DNA Correlation');
  logger.info('========================================================');
  logger.info(`Tokens      : ${specs.length}`);
  logger.info(`Window      : ${windowMinutes} minutes`);
  logger.info(`Min buy     : ${config.filters.minBuySol} SOL`);
  logger.info(`Min appears : ${config.dna.minAppearances} token(s)`);
  logger.info(`Top limit   : ${config.dna.topLimit}`);
  logger.info(`Mode        : ${args.dryRun ? 'DRY RUN (console)' : 'LIVE (Telegram)'}`);

  // Pre-flight: in LIVE mode, fail fast on missing Telegram creds BEFORE the
  // (potentially long) multi-token scan.
  if (!args.dryRun) {
    assertTelegramConfigured(config);
  }

  const solana = new SolanaService(config);
  const price = new PriceService(config);
  const correlation = new CorrelationService(config);
  const tokenMeta = new TokenMetadataService(config);

  // Kick off the (independent) price fetch immediately.
  const pricePromise = price.getSolPriceUsd();

  // Extract per token, SEQUENTIALLY, to stay friendly to the RPC.
  const extractions: TokenExtraction[] = [];
  const failures: { mint: string; reason: string }[] = [];

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i];
    if (spec === undefined) {
      continue;
    }
    logger.info(`[dna] (${i + 1}/${specs.length}) extracting ${spec.mint} ...`);
    const input: ExtractionInput = {
      mint: spec.mint,
      windowSeconds,
      ...(spec.start !== undefined ? { startTimeOverride: spec.start } : {}),
    };
    try {
      const [result, meta] = await Promise.all([
        solana.extractEarlyBuyers(input),
        tokenMeta.resolve(spec.mint),
      ]);
      extractions.push({ mint: spec.mint, meta, buyers: result.allQualifying });
      const label = meta.symbol ? `$${meta.symbol}` : spec.mint.slice(0, 8);
      logger.info(
        `[dna] (${i + 1}/${specs.length}) ${label} -> ` +
          `${result.allQualifying.length} qualifying wallets.`,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push({ mint: spec.mint, reason });
      logger.warn(`[dna] token ${spec.mint} failed, skipping: ${reason}`);
    }
    if (i < specs.length - 1 && config.dna.tokenDelayMs > 0) {
      await sleep(config.dna.tokenDelayMs);
    }
  }

  if (extractions.length === 0) {
    throw new Error(
      `All ${specs.length} token extractions failed. Last reasons: ` +
        failures
          .slice(-3)
          .map((f) => `${f.mint}: ${f.reason}`)
          .join(' | '),
    );
  }
  if (failures.length > 0) {
    logger.warn(`[dna] ${failures.length}/${specs.length} token(s) failed and were skipped.`);
  }

  const { profiles, totalRecurringWallets } = correlation.correlate(extractions);
  const solPrice = await pricePromise;

  const report: DnaReport = {
    tokensAnalyzed: extractions.map((e) => e.mint),
    tokenMetas: extractions.flatMap((e) => (e.meta ? [e.meta] : [])),
    totalTokens: extractions.length,
    solPriceUsd: solPrice.usd,
    priceSource: solPrice.source,
    minAppearances: config.dna.minAppearances,
    minBuySol: config.filters.minBuySol,
    profiles,
    totalRecurringWallets,
    generatedAt: Math.floor(Date.now() / 1000),
  };

  logger.info(
    `[dna] done. ${totalRecurringWallets} recurring wallet(s); ` +
      `showing top ${profiles.length}.`,
  );

  if (args.dryRun) {
    process.stdout.write(`\n${buildDnaReportMessage(report)}\n`);
    return;
  }

  const telegram = new TelegramService(config);
  await telegram.sendDnaReport(report);
  logger.info('[telegram] DNA leaderboard delivered ✅');
}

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

process.on('unhandledRejection', (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  logger.error(`Unhandled rejection: ${message}`);
  process.exit(1);
});
