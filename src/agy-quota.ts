import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_NOTIFICATION_TIMEZONE } from './notifications.js';

function resolveAgyBinary(explicit?: string): string {
  if (explicit) return explicit;
  const home = homedir();
  const candidates = [
    process.env.AGY_BIN,
    join(home, '.local', 'bin', 'agy'),
    join(home, '.gemini', 'antigravity-cli', 'bin', 'agy'),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* try next */ }
  }
  return 'agy';
}

export interface QuotaBucket {
  remainingPercent: number;
  resetTime?: string;
}

export interface QuotaGroupSnapshot {
  fiveHour?: QuotaBucket;
  weekly?: QuotaBucket;
}

export interface AgyQuotaSnapshot {
  fetchedAt: number;
  gemini?: QuotaGroupSnapshot;
  thirdParty?: QuotaGroupSnapshot;
}

export interface AgyQuotaProvider {
  get(model?: string): QuotaGroupSnapshot | undefined;
  warm(): void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseBucket(raw: unknown): QuotaBucket | undefined {
  const rec = asRecord(raw);
  const fraction = rec.remaining_fraction;
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return undefined;
  const remainingPercent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  const resetTime = typeof rec.reset_time === 'string' && rec.reset_time.trim() ? rec.reset_time.trim() : undefined;
  return { remainingPercent, ...(resetTime ? { resetTime } : {}) };
}

export function parseAgyUsageJson(raw: string, now = Date.now()): AgyQuotaSnapshot | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
  const command = asRecord(parsed.command);
  const data = asRecord(command.data);
  const groups = Array.isArray(data.groups) ? data.groups : [];
  if (!groups.length) return undefined;

  let gemini: QuotaGroupSnapshot | undefined;
  let thirdParty: QuotaGroupSnapshot | undefined;

  for (const entry of groups) {
    const group = asRecord(entry);
    const name = typeof group.name === 'string' ? group.name.toLowerCase() : '';
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const parsedGroup: QuotaGroupSnapshot = {};
    let hasGeminiId = false;
    let hasThirdPartyId = false;

    for (const rawBucket of buckets) {
      const rec = asRecord(rawBucket);
      const id = typeof rec.id === 'string' ? rec.id.toLowerCase() : '';
      const window = typeof rec.window === 'string' ? rec.window.toLowerCase() : '';
      if (id.startsWith('gemini')) hasGeminiId = true;
      if (id.startsWith('3p')) hasThirdPartyId = true;
      const bucket = parseBucket(rec);
      if (!bucket) continue;
      if (window === '5h' || id.endsWith('-5h')) parsedGroup.fiveHour = bucket;
      else if (window === 'weekly' || id.endsWith('-weekly')) parsedGroup.weekly = bucket;
    }

    if (!parsedGroup.fiveHour && !parsedGroup.weekly) continue;
    if (hasGeminiId || name.includes('gemini')) gemini = parsedGroup;
    else if (hasThirdPartyId || name.includes('claude') || name.includes('gpt')) thirdParty = parsedGroup;
  }

  if (!gemini && !thirdParty) return undefined;
  return { fetchedAt: now, ...(gemini ? { gemini } : {}), ...(thirdParty ? { thirdParty } : {}) };
}

export function selectAgyQuotaGroup(snapshot: AgyQuotaSnapshot | undefined, model?: string): QuotaGroupSnapshot | undefined {
  if (!snapshot) return undefined;
  const normalized = (model ?? '').toLowerCase();
  if (/(?:claude|gpt|opus|sonnet|haiku)/.test(normalized)) {
    return snapshot.thirdParty ?? snapshot.gemini;
  }
  return snapshot.gemini ?? snapshot.thirdParty;
}

export function formatQuotaReset(iso: string | undefined, kind: '5h' | 'weekly', timeZone = DEFAULT_NOTIFICATION_TIMEZONE): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
    if (kind === '5h') return `${get('hour')}:${get('minute')} 重置`;
    return `${get('month')}-${get('day')} 重置`;
  } catch {
    return undefined;
  }
}

export class AgyQuotaPoller implements AgyQuotaProvider {
  #snapshot?: AgyQuotaSnapshot;
  #inFlight?: Promise<void>;
  #lastAttemptAt = 0;
  #disabledUntil = 0;
  readonly #refreshMs: number;
  readonly #command: string;

  constructor(options: { refreshMs?: number; command?: string } = {}) {
    this.#refreshMs = options.refreshMs ?? 120_000;
    this.#command = resolveAgyBinary(options.command);
  }

  warm(): void {
    this.#triggerRefresh();
  }

  get(model?: string): QuotaGroupSnapshot | undefined {
    const now = Date.now();
    if (now >= this.#disabledUntil && now - this.#lastAttemptAt >= this.#refreshMs) {
      this.#triggerRefresh();
    }
    return selectAgyQuotaGroup(this.#snapshot, model);
  }

  #triggerRefresh(): void {
    if (this.#inFlight) return;
    const now = Date.now();
    if (now < this.#disabledUntil) return;
    this.#lastAttemptAt = now;
    this.#inFlight = new Promise<void>(resolve => {
      execFile(this.#command, ['usage', '--json'], { timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err) {
          // CLI 不存在或暂时超时时退避 5 分钟，绝不阻塞桥接主循环。
          const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
          this.#disabledUntil = Date.now() + (missing ? 30 * 60_000 : 5 * 60_000);
          resolve();
          return;
        }
        const parsed = parseAgyUsageJson(stdout, Date.now());
        if (parsed) this.#snapshot = parsed;
        resolve();
      });
    }).finally(() => {
      this.#inFlight = undefined;
    });
  }
}
