import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { DEFAULT_NOTIFICATION_TIMEZONE, validateNotificationTimezone } from './notifications.js';
import type { RuntimeMode } from './types.js';

const RUNTIME_MODES: readonly RuntimeMode[] = ['full-access', 'auto', 'auto-accept-edits', 'approval-required'];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface Config {
  t3: { origin: string; tokenFile: string; expectedVersion?: string };
  feishu: { appId: string; secretFile: string; ownerId: string; pairingTokenFile?: string; allowedUsers: string[]; domain: 'feishu' | 'lark'; allowedBots?: {openId:string;chatId:string;expiresAt:string}[] };
  notifications?: { timezone:string };
  stateDirectory: string;
  discovery: { enabled: boolean; projectIds: string[]; roots: string[]; providers: string[] };
  defaults: { projectId?: string; provider: string; runtimeMode: RuntimeMode };
  contextWindowOverrides?: Record<string, number>;
  pollMs: number;
  maxAttachmentBytes: number;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError('Expected configuration object');
  return value as Record<string, unknown>;
}
function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`Missing ${name}`);
  return value;
}
function strings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v)) throw new ConfigError('Expected string array');
  return value as string[];
}
function path(value: unknown, name: string): string {
  const p = string(value, name);
  if (!isAbsolute(p)) throw new ConfigError(`${name} must be absolute`);
  return resolve(p);
}
export function readSecret(filename: string): string {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filename, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new ConfigError('Credential file must not be a symlink');
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16384) throw new ConfigError('Credential file must be private (0600), regular and bounded');
    const value = readFileSync(fd, 'utf8').trim();
    if (!value || /\s/.test(value)) throw new ConfigError('Invalid credential file');
    return value;
  } finally {
    closeSync(fd);
  }
}
export function loadConfig(filename: string): Config {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConfigError('Invalid JSON configuration');
    throw error;
  }
  const raw = object(parsed);
  const t3 = object(raw.t3), feishu = object(raw.feishu);
  const discovery = object(raw.discovery ?? {}), defaults = object(raw.defaults ?? {});
  const notifications=object(raw.notifications??{});
  const timezone=string(notifications.timezone??DEFAULT_NOTIFICATION_TIMEZONE,'notifications.timezone');
  try {
    validateNotificationTimezone(timezone);
  } catch {
    throw new ConfigError('Invalid notifications.timezone');
  }
  let origin: URL;
  try {
    origin = new URL(string(t3.origin, 't3.origin'));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError('Invalid t3.origin URL');
  }
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new ConfigError('T3 origin must contain no credentials, path or query');
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname))) throw new ConfigError('Use HTTPS or loopback for T3');
  const ownerId = typeof feishu.ownerId === 'string' ? feishu.ownerId : '';
  const pairingTokenFile = feishu.pairingTokenFile === undefined ? undefined : path(feishu.pairingTokenFile, 'feishu.pairingTokenFile');
  if (!ownerId && !pairingTokenFile) throw new ConfigError('Set ownerId or a private pairingTokenFile');
  if (feishu.domain !== undefined && feishu.domain !== 'feishu' && feishu.domain !== 'lark') throw new ConfigError('Invalid Feishu domain');
  const allowedBots=feishu.allowedBots===undefined?[]:Array.isArray(feishu.allowedBots)?feishu.allowedBots.map(value=>{
    const bot=object(value),openId=string(bot.openId,'bot.openId'),chatId=string(bot.chatId,'bot.chatId'),expiresAt=string(bot.expiresAt,'bot.expiresAt');
    if(!/^ou_[\w-]+$/.test(openId)||!/^oc_[\w-]+$/.test(chatId)||!Number.isFinite(Date.parse(expiresAt)))throw new ConfigError('Invalid bot allowlist entry');
    return {openId,chatId,expiresAt};
  }):(()=>{throw new ConfigError('Expected bot allowlist array')})();
  const pollMs = Number(raw.pollMs ?? 3000), maxAttachmentBytes = Number(raw.maxAttachmentBytes ?? 30 * 1024 * 1024);
  if (!Number.isInteger(pollMs) || pollMs < 1000 || pollMs > 60000) throw new ConfigError('pollMs must be 1000..60000');
  if (!Number.isInteger(maxAttachmentBytes) || maxAttachmentBytes < 1 || maxAttachmentBytes > 50 * 1024 * 1024) throw new ConfigError('Invalid attachment limit');
  let contextWindowOverrides: Record<string, number> | undefined;
  if (raw.contextWindowOverrides !== undefined) {
    const entries = object(raw.contextWindowOverrides);
    contextWindowOverrides = Object.create(null) as Record<string, number>;
    for (const [key, value] of Object.entries(entries)) {
      const normalized = key.trim();
      const limit = Number(value);
      if (!normalized || normalized === '__proto__' || normalized === 'constructor' || normalized === 'prototype' || !Number.isInteger(limit) || limit < 1000 || limit > 100_000_000) {
        throw new ConfigError(`Invalid contextWindowOverrides entry: ${key}`);
      }
      contextWindowOverrides[normalized] = limit;
    }
  }
  const runtimeMode = defaults.runtimeMode === undefined ? 'full-access' : string(defaults.runtimeMode, 'defaults.runtimeMode');
  if (!RUNTIME_MODES.includes(runtimeMode as RuntimeMode)) throw new ConfigError('Invalid defaults.runtimeMode');
  return {
    t3: { origin: origin.origin, tokenFile: path(t3.tokenFile, 't3.tokenFile'), ...(t3.expectedVersion !== undefined ? { expectedVersion: String(t3.expectedVersion) } : {}) },
    feishu: { appId: string(feishu.appId, 'feishu.appId'), secretFile: path(feishu.secretFile, 'feishu.secretFile'), ownerId,
      pairingTokenFile, allowedUsers: [...new Set([ownerId, ...strings(feishu.allowedUsers)].filter(Boolean))], domain: feishu.domain === 'lark' ? 'lark' : 'feishu',allowedBots },
    notifications:{timezone},
    stateDirectory: path(raw.stateDirectory, 'stateDirectory'),
    discovery: { enabled: discovery.enabled !== false, projectIds: strings(discovery.projectIds), roots: strings(discovery.roots).map(p => path(p, 'discovery.roots')), providers: strings(discovery.providers) },
    defaults: { projectId: typeof defaults.projectId === 'string' ? defaults.projectId : undefined, provider: defaults.provider === undefined ? 'antigravity' : string(defaults.provider, 'defaults.provider'), runtimeMode: runtimeMode as RuntimeMode },
    ...(contextWindowOverrides ? { contextWindowOverrides } : {}),
    pollMs, maxAttachmentBytes,
  };
}
