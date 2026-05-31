/**
 * Telegram notification layer.
 *
 * Builds the "elite" Historical Early Buyers report (HTML parse mode, active
 * Solscan hyperlinks) and delivers it via the Bot API, transparently splitting
 * messages that exceed Telegram's 4096-character limit and honouring 429
 * `retry_after` hints.
 */
import axios, { AxiosError } from 'axios';
import type { AppConfig } from '../config';
import type { AggregatedBuyer, DnaReport, ReportData, WalletDnaProfile } from '../types';
import { retryWithBackoff, sleep } from '../utils/async';
import {
  escapeHtml,
  formatPrice,
  formatRelativeTime,
  formatSol,
  formatUsd,
  shortenAddress,
  solscanAccountUrl,
} from '../utils/format';
import { logger } from '../utils/logger';

/** Telegram hard limit per message. We stay safely below it. */
const TELEGRAM_MAX_MESSAGE = 4096;
const SAFE_CHUNK_SIZE = 3800;
const CABAL_LABEL = '[⚠️ POTENTIAL CABAL/DEV]';

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramError';
  }
}

export class TelegramService {
  private readonly apiBase: string;

  constructor(private readonly config: AppConfig) {
    this.apiBase = `https://api.telegram.org/bot${config.telegram.botToken}`;
  }

  /** Build the report and send it (chunked if necessary). */
  public async sendReport(report: ReportData): Promise<void> {
    await this.sendChunked(buildReportMessage(report));
  }

  /** Build and send the Layer 2 Smart Money DNA leaderboard. */
  public async sendDnaReport(report: DnaReport): Promise<void> {
    await this.sendChunked(buildDnaReportMessage(report));
  }

  /** Split a long HTML message and deliver each chunk with gentle pacing. */
  private async sendChunked(message: string): Promise<void> {
    const chunks = splitIntoChunks(message, SAFE_CHUNK_SIZE);
    logger.info(`[telegram] sending report in ${chunks.length} message(s).`);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk === undefined) {
        continue;
      }
      await this.sendMessage(chunk);
      // Gentle pacing between chunks to avoid per-chat flood limits.
      if (i < chunks.length - 1) {
        await sleep(400);
      }
    }
  }

  /** Low-level sendMessage with retry/backoff and retry_after handling. */
  public async sendMessage(text: string): Promise<void> {
    if (text.length > TELEGRAM_MAX_MESSAGE) {
      throw new TelegramError(
        `Refusing to send: message length ${text.length} exceeds Telegram limit.`,
      );
    }
    await retryWithBackoff(
      async () => {
        try {
          const { data } = await axios.post<TelegramApiResponse>(
            `${this.apiBase}/sendMessage`,
            {
              chat_id: this.config.telegram.chatId,
              text,
              parse_mode: 'HTML',
              disable_web_page_preview: this.config.telegram.disablePreview,
            },
            { timeout: 15_000, headers: { 'Content-Type': 'application/json' } },
          );
          if (!data.ok) {
            throw new TelegramError(`Telegram API returned not-ok: ${data.description ?? 'unknown'}`);
          }
        } catch (error) {
          throw await normaliseTelegramError(error);
        }
      },
      {
        maxRetries: this.config.rpc.maxRetries,
        baseMs: this.config.rpc.backoffBaseMs,
        maxMs: this.config.rpc.backoffMaxMs,
        label: 'telegram:sendMessage',
      },
    );
  }
}

// ==========================================================================
// Message building (pure, exported for testing)
// ==========================================================================

export function buildReportMessage(report: ReportData): string {
  const lines: string[] = [];

  const windowMinutes = Math.round(report.windowSeconds / 60);
  lines.push('🚀 <b>HISTORICAL EARLY BUYERS REPORT</b> 🚀');
  lines.push(`Token: <code>${escapeHtml(report.mint)}</code>`);
  lines.push(
    `Filter: Min Buy ${escapeHtml(formatSol(report.minBuySol))} SOL | ` +
      `SOL Price: ${escapeHtml(formatPrice(report.solPriceUsd))} ` +
      `<i>(${escapeHtml(report.priceSource)})</i>`,
  );
  lines.push(
    `Window: first ${windowMinutes}m since LP creation | ` +
      `Qualifying wallets: ${report.totalQualifyingWallets}`,
  );

  // ---- Tier 1 ----
  lines.push('');
  lines.push(
    `⚡ <b>TIER 1: HARDCORE SNIPERS</b> (0-${report.tier1MaxSeconds}s)`,
  );
  if (report.tier1.length === 0) {
    lines.push('<i>— no qualifying snipers —</i>');
  } else {
    report.tier1.forEach((buyer, i) => {
      lines.push(renderBuyerLine(i + 1, buyer, report.solPriceUsd));
    });
  }

  // ---- Tier 2 ----
  lines.push('');
  lines.push(
    `🧠 <b>TIER 2: HIGH-CONVICTION BUYERS</b> (${report.tier1MaxSeconds}s-${windowMinutes}m)`,
  );
  if (report.tier2.length === 0) {
    lines.push('<i>— no qualifying buyers —</i>');
  } else {
    report.tier2.forEach((buyer, i) => {
      lines.push(renderBuyerLine(i + 1, buyer, report.solPriceUsd));
    });
  }

  lines.push('');
  lines.push(
    `<i>Generated ${new Date(report.generatedAt * 1000).toISOString()} · ` +
      `t0 ${new Date(report.t0BlockTime * 1000).toISOString()}</i>`,
  );

  return lines.join('\n');
}

/** Render one ranked buyer row exactly in the spec template style. */
export function renderBuyerLine(
  rank: number,
  buyer: AggregatedBuyer,
  solPriceUsd: number,
): string {
  const short = shortenAddress(buyer.wallet);
  const link = `🔗 <a href="${solscanAccountUrl(buyer.wallet)}">${escapeHtml(short)}</a>`;
  const sol = formatSol(buyer.totalSolSpent);
  const usd = formatUsd(buyer.totalSolSpent * solPriceUsd);
  const when = formatRelativeTime(buyer.firstBuy.relativeSeconds);
  const cabal = buyer.isCabal ? ` ${CABAL_LABEL}` : '';
  return `${rank}. ${link} | Buy: ${escapeHtml(sol)} SOL (~${escapeHtml(usd)}) | Waktu: ${escapeHtml(when)}${cabal}`;
}

// ==========================================================================
// Layer 2 — Smart Money DNA leaderboard (pure, exported for testing)
// ==========================================================================

export function buildDnaReportMessage(report: DnaReport): string {
  const lines: string[] = [];

  lines.push('🧬 <b>SMART MONEY DNA LEADERBOARD</b> 🧬');
  lines.push(
    `Tokens analyzed: <b>${report.totalTokens}</b> | ` +
      `Min appearances: ${report.minAppearances} | ` +
      `Min buy: ${escapeHtml(formatSol(report.minBuySol))} SOL`,
  );
  lines.push(
    `SOL Price: ${escapeHtml(formatPrice(report.solPriceUsd))} ` +
      `<i>(${escapeHtml(report.priceSource)})</i> | ` +
      `Recurring wallets: ${report.totalRecurringWallets}`,
  );

  lines.push('');
  if (report.profiles.length === 0) {
    lines.push(
      '<i>No wallet appeared in enough tokens to qualify. ' +
        'Try lowering DNA_MIN_APPEARANCES or adding more tokens.</i>',
    );
  } else {
    report.profiles.forEach((profile, i) => {
      lines.push(renderDnaProfileLine(i + 1, profile, report.solPriceUsd));
    });
  }

  lines.push('');
  lines.push(
    `<i>Generated ${new Date(report.generatedAt * 1000).toISOString()}</i>`,
  );

  return lines.join('\n');
}

/**
 * Render one ranked DNA wallet. Example:
 *   1. 🧬 <a ...>7xKX...39aB</a> | Score: 38.4 | 4/6 tokens | T1:3 T2:1 | 62.0 SOL (~$9,184)
 */
export function renderDnaProfileLine(
  rank: number,
  profile: WalletDnaProfile,
  solPriceUsd: number,
): string {
  const short = shortenAddress(profile.wallet);
  const link = `🧬 <a href="${solscanAccountUrl(profile.wallet)}">${escapeHtml(short)}</a>`;
  const score = profile.dnaScore.toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const sol = formatSol(profile.totalSolSpent);
  const usd = formatUsd(profile.totalSolSpent * solPriceUsd);
  const tiers = `T1:${profile.tier1Count} T2:${profile.tier2Count}`;
  const cabal = profile.cabalAppearances > 0 ? ` ${CABAL_LABEL} x${profile.cabalAppearances}` : '';
  return (
    `${rank}. ${link} | Score: ${escapeHtml(score)} | ` +
    `${profile.appearances} tokens | ${tiers} | ` +
    `${escapeHtml(sol)} SOL (~${escapeHtml(usd)})${cabal}`
  );
}

/**
 * Split a long HTML message into chunks under `maxSize`, never breaking a line
 * (each report line is self-contained valid HTML, so line boundaries are safe).
 */
export function splitIntoChunks(message: string, maxSize: number): string[] {
  if (message.length <= maxSize) {
    return [message];
  }
  const chunks: string[] = [];
  let current = '';
  for (const line of message.split('\n')) {
    // +1 accounts for the newline we re-add.
    if (current.length + line.length + 1 > maxSize && current.length > 0) {
      chunks.push(current);
      current = '';
    }
    current = current.length === 0 ? line : `${current}\n${line}`;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

// ==========================================================================
// Error normalisation
// ==========================================================================

interface TelegramApiResponse {
  ok: boolean;
  description?: string;
  parameters?: { retry_after?: number };
}

/**
 * Convert an Axios/Telegram error into a retry-classifiable Error. When the API
 * supplies `retry_after`, we sleep for that window before bubbling up so the
 * subsequent backoff retry lands after the flood-wait expires.
 */
async function normaliseTelegramError(error: unknown): Promise<Error> {
  if (axios.isAxiosError(error)) {
    const ax = error as AxiosError<TelegramApiResponse>;
    const status = ax.response?.status;
    const description = ax.response?.data?.description ?? ax.message;
    const retryAfter = ax.response?.data?.parameters?.retry_after;
    if (status === 429 && typeof retryAfter === 'number') {
      logger.warn(`[telegram] flood wait: sleeping ${retryAfter}s (retry_after).`);
      await sleep(retryAfter * 1000);
      return new TelegramError(`429 Too Many Requests (retry_after=${retryAfter})`);
    }
    return new TelegramError(`HTTP ${status ?? '?'}: ${description}`);
  }
  return error instanceof Error ? error : new TelegramError(String(error));
}
