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
  formatTokenTitle,
  formatUsd,
  shortenAddress,
  solscanAccountUrl,
} from '../utils/format';
import { logger } from '../utils/logger';

/** Telegram hard limit per message. We stay safely below it. */
const TELEGRAM_MAX_MESSAGE = 4096;
const SAFE_CHUNK_SIZE = 3800;
const CABAL_LABEL = '[⚠️ POTENTIAL CABAL/DEV]';

/** Human-readable suffix explaining WHY a wallet was flagged. */
function cabalReasonSuffix(reasons: readonly string[]): string {
  if (reasons.length === 0) {
    return '';
  }
  const map: Record<string, string> = {
    'same-block-bundle': 'same-block bundle',
    'common-funder': 'shared funder',
  };
  const labels = reasons.map((r) => map[r] ?? r);
  return ` ${CABAL_LABEL} <i>(${escapeHtml(labels.join(', '))})</i>`;
}

export class TelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramError';
  }
}

export class TelegramService {
  private readonly apiBase: string;
  private readonly chatId: string;

  constructor(private readonly config: AppConfig) {
    const { botToken, chatId } = config.telegram;
    if (!botToken || !chatId) {
      const missing = [
        !botToken ? 'TELEGRAM_BOT_TOKEN' : null,
        !chatId ? 'TELEGRAM_CHAT_ID' : null,
      ]
        .filter(Boolean)
        .join(', ');
      throw new TelegramError(
        `Telegram is not configured (missing ${missing}). ` +
          `Set the variable(s) in .env, or use --dry-run to print the report instead.`,
      );
    }
    this.chatId = chatId;
    this.apiBase = `https://api.telegram.org/bot${botToken}`;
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
              chat_id: this.chatId,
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
  const title = formatTokenTitle(
    report.mint,
    report.tokenMeta?.symbol,
    report.tokenMeta?.name,
  );
  lines.push('🚀 <b>HISTORICAL EARLY BUYERS REPORT</b> 🚀');
  lines.push(`Token: <b>${escapeHtml(title)}</b>`);
  lines.push(`Mint: <code>${escapeHtml(report.mint)}</code>`);
  lines.push(
    `Filter: Min Buy ${escapeHtml(formatSol(report.minBuySol))} SOL | ` +
      `SOL Price: ${escapeHtml(formatPrice(report.solPriceUsd))} ` +
      `<i>(${escapeHtml(report.priceSource)})</i>`,
  );
  lines.push(
    `Window: first ${windowMinutes}m since ${escapeHtml(report.t0Dex)} LP creation | ` +
      `Qualifying wallets: ${report.totalQualifyingWallets}`,
  );
  lines.push(
    '<i>Each row shows the FIRST buy (size @ time) and the wallet TOTAL across the window.</i>',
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

/**
 * Render one ranked buyer row. To avoid the misleading "25 SOL @ +2s" problem,
 * we show the FIRST buy (its own size + time) separately from the wallet TOTAL
 * across the whole window (with the number of buys).
 *
 * Example:
 *   1. 🔗 7xKX...39aB | First: 5.0 SOL @ +2s | Total: 25.0 SOL (~$3,705, 3 buys) [⚠️ ...]
 */
export function renderBuyerLine(
  rank: number,
  buyer: AggregatedBuyer,
  solPriceUsd: number,
): string {
  const short = shortenAddress(buyer.wallet);
  const link = `🔗 <a href="${solscanAccountUrl(buyer.wallet)}">${escapeHtml(short)}</a>`;
  const firstSol = formatSol(buyer.firstBuy.solSpent);
  const when = formatRelativeTime(buyer.firstBuy.relativeSeconds);
  const totalSol = formatSol(buyer.totalSolSpent);
  const totalUsd = formatUsd(buyer.totalSolSpent * solPriceUsd);
  const buys = buyer.buyCount === 1 ? '1 buy' : `${buyer.buyCount} buys`;
  const venue = buyer.dexes.length > 0 ? ` | ${escapeHtml(buyer.dexes.join('/'))}` : '';
  const cabal = cabalReasonSuffix(buyer.cabalReasons);
  return (
    `${rank}. ${link} | ` +
    `First: ${escapeHtml(firstSol)} SOL @ ${escapeHtml(when)} | ` +
    `Total: ${escapeHtml(totalSol)} SOL (~${escapeHtml(totalUsd)}, ${buys})${venue}${cabal}`
  );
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
    lines.push(
      '<i>Score rewards recurrence across tokens; cabal/dev wallets are penalised.</i>',
    );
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
 * Render one ranked DNA wallet plus a compact per-token breakdown line.
 * Example:
 *   1. 🧬 7xKX...39aB | Score: 38.4 | 4 tokens | T1:3 T2:1 | 62.0 SOL (~$9,184)
 *      ↳ $WIF +2s · $BONK +6s · $POPCAT +3m · $MEW +1m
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
  const cabal =
    profile.cabalAppearances > 0
      ? ` ${CABAL_LABEL} <i>(in ${profile.cabalAppearances} token${profile.cabalAppearances > 1 ? 's' : ''})</i>`
      : '';

  // Per-token breakdown (cap to keep the line readable).
  const MAX_TOKENS_SHOWN = 6;
  const parts = profile.tokens
    .slice(0, MAX_TOKENS_SHOWN)
    .map((t) => {
      const label = t.symbol ? `$${t.symbol}` : shortenAddress(t.mint, 4, 3);
      return `${escapeHtml(label)} ${escapeHtml(formatRelativeTime(t.relativeSeconds))}`;
    });
  const more = profile.tokens.length > MAX_TOKENS_SHOWN
    ? ` +${profile.tokens.length - MAX_TOKENS_SHOWN} more`
    : '';
  const breakdown = parts.length > 0 ? `\n   ↳ ${parts.join(' · ')}${more}` : '';

  return (
    `${rank}. ${link} | Score: ${escapeHtml(score)} | ` +
    `${profile.appearances} tokens | ${tiers} | ` +
    `${escapeHtml(sol)} SOL (~${escapeHtml(usd)})${cabal}${breakdown}`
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
