import type { Config } from './config.js';
import { Store, stableId, type Binding, type Delivery } from './store.js';
import { compactModelName, compactProviderLabel, type FooterMetricItem, type FooterQuotaItem, type FooterTag, type ReplyFooterLayout } from './cards.js';
import { formatQuotaReset } from './usage-limits.js';
import { DEFAULT_NOTIFICATION_TIMEZONE, defaultNotificationPolicy, suppressQueuedNotification } from './notifications.js';
import type { QueueFeedback } from './queue.js';
import type { ChatMessage, Json, PlatformMessage, QueueRun, QuotaWindow, ThreadSnapshot, TokenUsage, TurnMetrics } from './types.js';

function formatCompactTokens(value: number): string {
  if (value < 1000) return String(Math.round(value));
  if (value < 100_000) return value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  if (value < 1_000_000) return `${Math.round(value / 1000)}K`;
  return value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
}

function formatDurationMs(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60), remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60), remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}

function formatTtftMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatDurationMs(ms);
}

function formatWindowLimit(value: number): string {
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  return value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 });
}

function contextWindowText(window: ChatMessage['contextWindow']): string | undefined {
  if (!window) return;
  const { usedTokens, maxTokens } = window;
  if (usedTokens !== undefined && maxTokens !== undefined) {
    return `${formatCompactTokens(usedTokens)}/${formatWindowLimit(maxTokens)}`;
  }
  if (usedTokens !== undefined) return formatCompactTokens(usedTokens);
  if (maxTokens !== undefined) return `窗口 ${formatWindowLimit(maxTokens)}`;
}

const providerOverrideAliases: Record<string, string[]> = {
  agy: ['antigravity'],
  'claude code': ['claudeagent'],
};

function resolveContextWindowOverride(
  overrides: Record<string, number> | undefined,
  providerLabel: string | undefined,
  modelName: string | undefined,
): number | undefined {
  if (!overrides) return undefined;
  const byLower = new Map<string, number>();
  for (const [key, value] of Object.entries(overrides)) {
    byLower.set(key.trim().toLowerCase(), value);
  }
  if (!byLower.size) return undefined;
  const pLower = providerLabel?.trim().toLowerCase();
  const mLower = modelName?.trim().toLowerCase();
  const pKeys = pLower ? [pLower, ...(providerOverrideAliases[pLower] ?? [])] : [];
  if (pKeys.length && mLower) {
    for (const pKey of pKeys) {
      const hit = byLower.get(`${pKey}:${mLower}`);
      if (hit !== undefined) return hit;
    }
  }
  if (mLower) {
    const hit = byLower.get(mLower);
    if (hit !== undefined) return hit;
  }
  for (const pKey of pKeys) {
    const hit = byLower.get(pKey);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function buildFusionCFooter(
  providerLabel: string | undefined,
  modelName: string | undefined,
  effort: string | undefined,
  window: ChatMessage['contextWindow'],
  contextText: string | undefined,
  turnMetrics?: TurnMetrics,
  totals?: TokenUsage,
  usageLimits?: QuotaWindow[],
): ReplyFooterLayout {
  const identity = [compactProviderLabel(providerLabel), compactModelName(modelName)].filter(Boolean).join(' · ') || 'T3';
  const perf: string[] = [];
  if (turnMetrics?.ttftMs !== undefined) perf.push(`首字 ${formatTtftMs(turnMetrics.ttftMs)}`);
  if (turnMetrics?.tokensPerSec !== undefined) perf.push(`${turnMetrics.tokensPerSec} tok/s`);
  if (turnMetrics?.durationMs !== undefined) perf.push(`耗时 ${formatDurationMs(turnMetrics.durationMs)}`);

  let context: ReplyFooterLayout['context'];
  if (contextText) {
    const pct = window?.usedTokens !== undefined && window?.maxTokens
      ? Math.max(0, Math.min(100, Math.round(100 * window.usedTokens / window.maxTokens))) : undefined;
    const barColor = pct === undefined ? undefined : (pct >= 80 ? 'red' : pct >= 60 ? 'orange' : 'blue');
    context = { text: contextText, ...(pct !== undefined && barColor ? { bar: { percent: pct, color: barColor } } : {}) };
  }

  let cache: ReplyFooterLayout['cache'];
  const turn = turnMetrics?.turnUsage;
  const cacheSource = turn && turn.inputTokens > 0 && ((turn.cachedInputTokens ?? 0) > 0 || (turn.cacheCreationTokens ?? 0) > 0)
    ? turn
    : (totals && totals.inputTokens > 0 && ((totals.cachedInputTokens ?? 0) > 0 || (totals.cacheCreationTokens ?? 0) > 0) ? totals : undefined);
  if (cacheSource) {
    if ((cacheSource.cachedInputTokens ?? 0) === 0 && (cacheSource.cacheCreationTokens ?? 0) > 0) {
      cache = { percent: 0, label: '写入缓存', color: 'grey' };
    } else {
      const pct = Math.min(100, Math.floor((cacheSource.cachedInputTokens ?? 0) * 100 / cacheSource.inputTokens));
      cache = { percent: pct, ...(pct < 50 ? { color: 'red' as const } : pct < 80 ? { color: 'orange' as const } : {}) };
    }
  }

  const quotas: NonNullable<ReplyFooterLayout['quotas']> = [];
  const quotaBarColor = (pct: number): 'green' | 'orange' | 'red' => pct >= 50 ? 'green' : pct >= 20 ? 'orange' : 'red';
  for (const q of usageLimits ?? []) {
    const reset = formatQuotaReset(q.resetsAt);
    quotas.push({
      label: q.label,
      percent: q.remainingPercent,
      bar: { percent: q.remainingPercent, color: quotaBarColor(q.remainingPercent) },
      ...(reset ? { reset } : {}),
    });
  }

  return {
    identity,
    ...(effort ? { effort } : {}),
    perf,
    ...(context ? { context } : {}),
    ...(cache ? { cache } : {}),
    ...(quotas.length ? { quotas } : {}),
  };
}

export type ReplyMetadata = {
  providerLabel?: string; model?: string; effort?: string; context?: string;
  footerTags?: FooterTag[]; footerMetrics?: FooterMetricItem[]; footerQuotas?: FooterQuotaItem[]; footerLayout?: ReplyFooterLayout; metrics?: string;
  mention?: string; mentionMessageId?: string;
  steerMentions?: { inputId: string; messageId: string; recipient?: string }[];
};

export type SteeredReply = { input: ChatMessage; reply?: ChatMessage };

export function steeredReplies(
  snapshot: ThreadSnapshot, runs: Map<string, QueueRun>, commentary: Set<string>, cutoff: string,
): Map<string, SteeredReply> {
  const promoted = new Map(snapshot.promotedSteers?.filter(steer => steer.status === 'completed')
    .map(steer => [steer.userMessageId, steer.runId]));
  const replies = new Map<string, SteeredReply>();
  if (!promoted.size) return replies;
  for (const input of snapshot.messages) {
    const runId = promoted.get(input.id);
    if (input.role !== 'user' || !runId || runs.get(runId)?.status !== 'completed') continue;
    const prior = replies.get(runId);
    if (!prior || input.createdAt > prior.input.createdAt) replies.set(runId, { input });
  }
  // Active steering can reopen a completed run under the same run ID.
  // Only its latest visible reply after the steering input gets the mention.
  for (const message of snapshot.messages) {
    const entry = message.runId ? replies.get(message.runId) : undefined;
    if (!entry || message.role !== 'assistant' || !message.complete || message.replyPlacement === 'pending' || message.replyPlacement === 'progress' || message.createdAt < cutoff ||
        message.createdAt < entry.input.createdAt || commentary.has(message.id)) continue;
    if (!entry.reply || message.createdAt >= entry.reply.createdAt) entry.reply = message;
  }
  return replies;
}

type ReplyNotification = { since: number; suppressed?: true };
const notificationKey = (outboxKey: string) => `notification:${outboxKey}`;
const replyMentionTag = /( · <\/font>| )<at id="(ou_[\w-]+)"><\/at>$/;

export interface ReplyFooterContext {
  config: Config;
  store: Store;
  queue: QueueFeedback;
}

function replyRecipient(ctx: ReplyFooterContext, binding: Binding, inputId: string, managedGroup: boolean): string | undefined {
  const origin = ctx.queue.origin(binding, inputId);
  if (origin) return origin.senderId;
  if (managedGroup && !ctx.store.isOrigin(inputId)) return ctx.config.feishu.ownerId;
}

export function replyFooter(
  ctx: ReplyFooterContext,
  binding: Binding,
  message: ChatMessage,
  run: QueueRun | undefined,
  managedGroup: boolean,
  steer?: SteeredReply,
) {
  const key = message.runId ? `replyMetadata:${binding.thread_id}:${message.runId}` : undefined;
  const stored = key ? ctx.store.meta(key) : undefined;
  const saved = (stored ? JSON.parse(stored) : {}) as ReplyMetadata;
  const providerLabel = message.providerLabel ?? saved.providerLabel;
  const modelName = message.model ?? saved.model;
  const rawEffort = message.effort ?? saved.effort;
  const effort = rawEffort === 'xhigh' ? 'Extra High' : rawEffort?.replace(/^\w/, first => first.toUpperCase());
  const legacyContext = /^上下文 ([\d,]+) \/ ([\d,]+) tokens$/.exec(saved.context ?? '');
  const rawWindow = message.contextWindow ?? (legacyContext ? {
    usedTokens: Number(legacyContext[1]!.replaceAll(',', '')), maxTokens: Number(legacyContext[2]!.replaceAll(',', '')),
  } : undefined);
  const overrideMax = resolveContextWindowOverride(ctx.config.contextWindowOverrides, providerLabel, modelName);
  const window = rawWindow && overrideMax !== undefined ? { ...rawWindow, maxTokens: overrideMax } : rawWindow;
  const resolvedContext = contextWindowText(window) ?? saved.context?.replace(/^上下文 /, '').replace(/ \(\d+%\)$/, '');
  if (message.turnMetrics?.turnId && message.turnMetrics.turnUsage) {
    ctx.store.recordTurnUsage(binding.thread_id, message.turnMetrics.turnId, message.turnMetrics.turnUsage);
  }
  const totals = message.complete ? ctx.store.threadTokenTotals(binding.thread_id) : undefined;
  const quotas = message.complete ? message.usageLimits : undefined;
  const hasLegacyFrozen = Boolean(!saved.footerLayout && (saved.footerTags?.length || saved.footerMetrics?.length || saved.footerQuotas?.length || saved.metrics));
  let footerLayout = saved.footerLayout;
  if (!hasLegacyFrozen) {
    const freshLayout = buildFusionCFooter(
      providerLabel, modelName, effort, window, resolvedContext,
      message.complete ? message.turnMetrics : undefined, totals, quotas,
    );
    if (!footerLayout) {
      footerLayout = freshLayout;
    } else if (message.complete) {
      // 若指标/额度比正文晚到一拍，补齐缺失字段；已有字段保持冻结。
      const perf = freshLayout.perf.length > footerLayout.perf.length ? freshLayout.perf : footerLayout.perf;
      footerLayout = {
        ...footerLayout,
        perf,
        context: footerLayout.context ?? freshLayout.context,
        cache: footerLayout.cache ?? freshLayout.cache,
        quotas: footerLayout.quotas?.length ? footerLayout.quotas : freshLayout.quotas,
      };
    }
  }
  const metadata: ReplyMetadata = {
    ...saved,
    providerLabel,
    model: modelName,
    effort: rawEffort,
    context: resolvedContext,
    footerLayout,
  };
  const isFinalEligible = message.replyPlacement !== 'progress' && message.replyPlacement !== 'pending';
  if (steer) {
    if (steer.reply?.id === message.id && metadata.mentionMessageId !== message.id &&
        message.createdAt >= ctx.store.meta('replySteerMentionsSince')! &&
        !metadata.steerMentions?.some(saved => saved.inputId === steer.input.id)) {
      metadata.steerMentions = [...(metadata.steerMentions ?? []), {
        inputId: steer.input.id, messageId: message.id, recipient: replyRecipient(ctx, binding, steer.input.id, managedGroup),
      }];
    }
  } else if (isFinalEligible && !metadata.mentionMessageId && !metadata.steerMentions?.length && message.complete && run?.status === 'completed') {
    metadata.mentionMessageId = message.id;
    if (message.createdAt >= ctx.store.meta('replyMentionsSince')!) {
      metadata.mention = replyRecipient(ctx, binding, run.userMessageId, managedGroup);
    }
  }
  // Keep the original footer when T3 pages this run out of its live window.
  const encoded = JSON.stringify(metadata);
  if (key && isFinalEligible && message.complete && encoded !== stored) ctx.store.setMeta(key, encoded);
  const mention = metadata.mentionMessageId === message.id ? metadata.mention :
    metadata.steerMentions?.find(saved => saved.messageId === message.id)?.recipient;
  return {
    source: metadata.providerLabel, model: metadata.model, effort, context: metadata.context,
    footerLayout: metadata.footerLayout,
    footerTags: metadata.footerLayout ? undefined : metadata.footerTags,
    footerMetrics: metadata.footerLayout ? undefined : metadata.footerMetrics,
    footerQuotas: metadata.footerLayout ? undefined : metadata.footerQuotas,
    metrics: metadata.footerLayout || metadata.footerMetrics?.length || metadata.footerQuotas?.length ? undefined : metadata.metrics,
    mention,
  };
}

export type ReplyFooter = ReturnType<typeof replyFooter>;

export function pendingReplyMention(store: Store, key: string, recipient: string, completedAt?: string): string | undefined {
  const stored = store.meta(notificationKey(key));
  if (stored) return (JSON.parse(stored) as ReplyNotification).suppressed ? undefined : recipient;
  const now = Date.now(), completed = Date.parse(completedAt ?? '');
  const since = Number.isFinite(completed) ? Math.min(completed, now) : now;
  store.setMeta(notificationKey(key), JSON.stringify({ since } satisfies ReplyNotification));
  return recipient;
}

export function applyReplyNotification(ctx: Pick<ReplyFooterContext, 'config' | 'store'>, row: Delivery): Delivery {
  if (!row.key.startsWith('message:') || !row.key.endsWith(':0') || !row.payload.includes('<at id=') ||
      row.attempt_payload?.includes('<at id=')) return row;
  const message = JSON.parse(row.payload) as PlatformMessage;
  if (message.type !== 'interactive') return row;
  const doc = JSON.parse(message.content) as { body: { elements: Json[] } };
  const footer = doc.body.elements.at(-1);
  if (typeof footer?.content !== 'string') return row;
  const recipient = replyMentionTag.exec(footer.content)?.[2];
  if (!recipient) return row;
  const now = Date.now();
  const saved = ctx.store.meta(notificationKey(row.key));
  const intent: ReplyNotification = saved ? JSON.parse(saved) : { since: Math.min(Date.parse(row.created_at), now) };
  const defaults = defaultNotificationPolicy(ctx.config.notifications?.timezone ?? DEFAULT_NOTIFICATION_TIMEZONE);
  const target = { chatId: row.chat_id, rootId: row.root_id || undefined };
  const history = ctx.store.notificationHistory(recipient, intent.since, now, target, defaults);
  if (!intent.suppressed && !suppressQueuedNotification(history, defaults, intent.since, now)) return row;
  // Persist suppression before attempting the body. Future snapshots and
  // retries must not add the mention back after the quiet period ends.
  ctx.store.setMeta(notificationKey(row.key), JSON.stringify({ ...intent, suppressed: true }));
  footer.content = footer.content.replace(replyMentionTag, (_, prefix: string) => prefix === ' · </font>' ? '</font>' : '');
  message.content = JSON.stringify(doc);
  ctx.store.stage(row.key, target, message);
  const payload = JSON.stringify(message);
  return { ...row, payload, hash: stableId(payload) };
}
