/**
 * Tiny dependency-free leveled logger.
 *
 * Writes structured-ish lines to stderr (so stdout stays clean for any piped
 * machine output) with an ISO timestamp and a level tag.
 */
import type { LogLevel } from '../config';

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_WEIGHT[level] <= LEVEL_WEIGHT[currentLevel];
}

function emit(level: LogLevel, message: string, meta?: unknown): void {
  if (!shouldLog(level)) {
    return;
  }
  const ts = new Date().toISOString();
  const tag = level.toUpperCase().padEnd(5, ' ');
  const line = `[${ts}] ${tag} ${message}`;
  if (meta !== undefined) {
    // eslint-disable-next-line no-console
    console.error(line, meta);
  } else {
    // eslint-disable-next-line no-console
    console.error(line);
  }
}

export const logger = {
  error: (message: string, meta?: unknown): void => emit('error', message, meta),
  warn: (message: string, meta?: unknown): void => emit('warn', message, meta),
  info: (message: string, meta?: unknown): void => emit('info', message, meta),
  debug: (message: string, meta?: unknown): void => emit('debug', message, meta),
};
