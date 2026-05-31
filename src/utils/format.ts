/**
 * Presentation helpers: address shortening, SOL/USD formatting, relative-time
 * rendering, Solscan links, and HTML escaping for the Telegram report.
 */

/** Shorten a base58 address to `AAAA...BBBB`. */
export function shortenAddress(address: string, lead = 4, tail = 4): string {
  if (address.length <= lead + tail + 3) {
    return address;
  }
  return `${address.slice(0, lead)}...${address.slice(-tail)}`;
}

/** Build a Solscan account URL. */
export function solscanAccountUrl(address: string): string {
  return `https://solscan.io/account/${address}`;
}

/** Build a Solscan transaction URL. */
export function solscanTxUrl(signature: string): string {
  return `https://solscan.io/tx/${signature}`;
}

/**
 * Escape the five characters Telegram's HTML parse mode treats specially.
 * Applied to any dynamic text placed OUTSIDE of an href attribute.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Format a SOL amount with up to 2 decimals, trailing zeros trimmed sensibly. */
export function formatSol(sol: number): string {
  if (!Number.isFinite(sol)) {
    return '0';
  }
  // Keep 1 decimal for whole-ish numbers, up to 2 for smaller ones.
  const decimals = sol >= 100 ? 1 : 2;
  return sol
    .toLocaleString('en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: decimals,
    });
}

/** Format a USD value as `$1,234` (no cents for readability). */
export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) {
    return '$0';
  }
  return `$${Math.round(usd).toLocaleString('en-US')}`;
}

/** Format the SOL spot price as `$148.20`. */
export function formatPrice(usd: number): string {
  if (!Number.isFinite(usd)) {
    return '$0.00';
  }
  return `$${usd.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Render seconds-since-t0 as a compact human label:
 *   2   -> "+2s"
 *   75  -> "+1m 15s"
 *   192 -> "+3m 12s"
 */
export function formatRelativeTime(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) {
    return `+${s}s`;
  }
  const minutes = Math.floor(s / 60);
  const seconds = s % 60;
  return seconds === 0 ? `+${minutes}m` : `+${minutes}m ${seconds}s`;
}

/**
 * Build a human-friendly token title: "$BONK (Bonk)" when known, falling back
 * to a shortened mint. `symbol`/`name` may be undefined.
 */
export function formatTokenTitle(
  mint: string,
  symbol: string | undefined,
  name: string | undefined,
): string {
  if (symbol && name && name.toLowerCase() !== symbol.toLowerCase()) {
    return `$${symbol} (${name})`;
  }
  if (symbol) {
    return `$${symbol}`;
  }
  if (name) {
    return name;
  }
  return shortenAddress(mint, 4, 4);
}
