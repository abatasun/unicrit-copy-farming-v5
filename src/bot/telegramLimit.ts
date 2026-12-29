/** Track Telegram flood-control so we stop sending until retry_after expires. */

let mutedUntilMs = 0;

export function isTelegram429(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const o = err as { error_code?: number; description?: string };
    if (o.error_code === 429) return true;
    if (typeof o.description === 'string' && /too many requests/i.test(o.description)) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b429\b|too many requests|retry after/i.test(msg);
}

/** True when Telegram told us to pause outbound messages. */
export function telegramSendMuted(): boolean {
  return Date.now() < mutedUntilMs;
}

/** Extend mute window from a Grammy / Telegram 429 error. */
export function muteTelegramFromError(err: unknown): number {
  if (!isTelegram429(err)) return 0;
  let retrySec = 60;
  if (err && typeof err === 'object') {
    const params = (err as { parameters?: { retry_after?: number } }).parameters;
    if (params?.retry_after != null && params.retry_after > 0) {
      retrySec = params.retry_after;
    }
  }
  const until = Date.now() + retrySec * 1000;
  if (until > mutedUntilMs) mutedUntilMs = until;
  return retrySec;
}

export function telegramMuteRemainingSec(): number {
  return Math.max(0, Math.ceil((mutedUntilMs - Date.now()) / 1000));
}
