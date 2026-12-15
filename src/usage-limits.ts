import type { QuotaWindow } from './types.js';

export interface RawUsageWindow {
  id: string;
  kind: string;
  label?: string;
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
  modelIds?: string[];
  providerIds?: string[];
}

export interface ProviderUsageLimits {
  driver: string;
  windows: RawUsageWindow[];
  modelAliases: Map<string, string>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return items.length ? items : undefined;
}

export function parseProviderUsageLimits(provider: Record<string, unknown>): ProviderUsageLimits | undefined {
  const usageLimits = asRecord(provider.usageLimits);
  const rawWindows = Array.isArray(usageLimits.windows) ? usageLimits.windows : [];
  if (!rawWindows.length) return undefined;

  const windows: RawUsageWindow[] = [];
  for (const entry of rawWindows) {
    const rec = asRecord(entry);
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const kind = typeof rec.kind === 'string' ? rec.kind.trim() : '';
    const usedPercent = rec.usedPercent;
    if (!id || !kind || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) continue;
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined;
    const resetsAt = typeof rec.resetsAt === 'string' && rec.resetsAt.trim() ? rec.resetsAt.trim() : undefined;
    const windowDurationMins = typeof rec.windowDurationMins === 'number' && Number.isFinite(rec.windowDurationMins) && rec.windowDurationMins > 0
      ? Math.round(rec.windowDurationMins)
      : undefined;
    const modelIds = stringArray(rec.modelIds);
    const providerIds = stringArray(rec.providerIds);
    windows.push({
      id,
      kind,
      usedPercent,
      ...(label ? { label } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      ...(modelIds ? { modelIds } : {}),
      ...(providerIds ? { providerIds } : {}),
    });
  }
  if (!windows.length) return undefined;

  const modelAliases = new Map<string, string>();
  const models = Array.isArray(provider.models) ? provider.models : [];
  for (const rawModel of models) {
    const rec = asRecord(rawModel);
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (!slug) continue;
    if (Array.isArray(rec.aliases)) {
      for (const alias of rec.aliases) {
        if (typeof alias === 'string' && alias.trim()) modelAliases.set(alias.trim(), slug);
      }
    }
  }

  const driver = typeof provider.driver === 'string' ? provider.driver.trim() : '';
  return { driver, windows, modelAliases };
}

function shortWindowLabel(window: RawUsageWindow): string {
  if (window.kind === 'weekly') return '7d';
  if (window.kind === 'monthly') return '30d';
  if (window.kind === 'session') {
    if (window.windowDurationMins !== undefined) {
      if (window.windowDurationMins >= 1440 && window.windowDurationMins % 1440 === 0) {
        return `${window.windowDurationMins / 1440}d`;
      }
      if (window.windowDurationMins >= 60 && window.windowDurationMins % 60 === 0) {
        return `${window.windowDurationMins / 60}h`;
      }
      if (window.windowDurationMins < 60) {
        return `${window.windowDurationMins}m`;
      }
      return `${Math.floor(window.windowDurationMins / 60)}h${window.windowDurationMins % 60}m`;
    }
    return window.label || '5h';
  }
  return window.label || window.id;
}

function toQuotaWindow(window: RawUsageWindow): QuotaWindow {
  const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
  return {
    label: shortWindowLabel(window),
    remainingPercent,
    ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
  };
}

export function selectProviderQuotaWindows(
  limits: ProviderUsageLimits | undefined,
  modelSlug?: string,
  modelName?: string,
): QuotaWindow[] {
  if (!limits || !limits.windows.length) return [];
  const resolvedSlug = modelSlug ? (limits.modelAliases.get(modelSlug) ?? modelSlug) : undefined;
  const providerPrefix = resolvedSlug?.includes('/') ? resolvedSlug.split('/')[0] : undefined;

  let candidates = limits.windows.filter(window => {
    if (resolvedSlug && window.modelIds?.length && !window.modelIds.includes(resolvedSlug)) return false;
    if (providerPrefix && window.providerIds?.length && !window.providerIds.includes(providerPrefix)) return false;
    return true;
  });

  if (limits.driver === 'antigravity') {
    const probe = `${resolvedSlug ?? ''} ${modelName ?? ''}`.toLowerCase();
    const wantsThirdParty = /(?:claude|gpt|opus|sonnet|haiku)/.test(probe);
    const preferredPrefix = wantsThirdParty ? '3p-' : 'gemini-';
    const fallbackPrefix = wantsThirdParty ? 'gemini-' : '3p-';
    const preferred = candidates.filter(window => window.id.toLowerCase().startsWith(preferredPrefix));
    const fallback = candidates.filter(window => window.id.toLowerCase().startsWith(fallbackPrefix));
    if (preferred.length) candidates = preferred;
    else if (fallback.length) candidates = fallback;
  } else if (limits.driver === 'codex') {
    const hasPlanWindows = candidates.some(window => window.id === 'primary' || window.id === 'secondary');
    if (hasPlanWindows) candidates = candidates.filter(window => window.id !== 'individual');
  } else if (limits.driver === 'opencode' && resolvedSlug && !resolvedSlug.startsWith('opencode-go/')) {
    candidates = candidates.filter(window => !window.id.startsWith('go_'));
  }

  const session = candidates.find(window => window.kind === 'session');
  const weekly = candidates.find(window => window.kind === 'weekly');
  const selected: RawUsageWindow[] = [];
  if (session) selected.push(session);
  if (weekly) selected.push(weekly);
  if (!selected.length) {
    const monthly = candidates.find(window => window.kind === 'monthly');
    if (monthly) selected.push(monthly);
    else selected.push(...candidates.slice(0, 2));
  }
  return selected.map(toQuotaWindow);
}

export function formatQuotaReset(iso: string | undefined, now = Date.now()): string | undefined {
  if (!iso) return undefined;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= now) return undefined;
  const totalMins = Math.floor((targetMs - now) / 60_000);
  if (totalMins < 1) return '<1m';
  if (totalMins < 60) return `${totalMins}m`;
  if (totalMins < 24 * 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
