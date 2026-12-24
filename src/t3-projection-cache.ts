import type { Json } from './types.js';

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const optional = (value: unknown): string | undefined => string(value) || undefined;

export type ThreadHistory = { messages: Json[]; items: Json[]; subagents: Json[] };
type CachedProjection = { sequence: number; projection: Json; historyCursor?: string; hasMoreHistory: boolean };

// Housekeeping events never touch the conversation projection; acknowledging
// them in place must not wake the whole synchronization pipeline for nothing.
const projectionNoise = new Set([
  'node.created', 'node.updated', 'checkpoint.captured', 'checkpoint-scope.created',
  'checkpoint-scope.updated', 'thread.visit-recorded', 'context-handoff.created', 'context-transfer.created',
]);

// Entity events that can be merged into the in-memory projection directly.
const projectionCollections: Record<string, string> = {
  'message.created': 'messages', 'message.updated': 'messages',
  'turn-item.created': 'turnItems', 'turn-item.updated': 'turnItems',
  'run.created': 'runs', 'run.updated': 'runs',
  'run-attempt.created': 'attempts', 'run-attempt.updated': 'attempts',
  'provider-thread.created': 'providerThreads', 'provider-thread.updated': 'providerThreads',
  'provider-turn.created': 'providerTurns', 'provider-turn.updated': 'providerTurns',
  'provider-session.created': 'providerSessions', 'provider-session.updated': 'providerSessions',
  'subagent.created': 'subagents', 'subagent.updated': 'subagents',
  'runtime-request.created': 'runtimeRequests', 'runtime-request.updated': 'runtimeRequests',
  'runtime-request.resolved': 'runtimeRequests',
};

function mergeProjectionRow(collection: string, existing: Json, incoming: Json): Json {
  if (collection === 'providerTurns') {
    const merged: Json = { ...incoming };
    if (!Object.keys(record(merged.tokenUsage)).length && Object.keys(record(existing.tokenUsage)).length) {
      merged.tokenUsage = existing.tokenUsage;
    }
    if (!Object.keys(record(merged.turnTokenUsage)).length && Object.keys(record(existing.turnTokenUsage)).length) {
      merged.turnTokenUsage = existing.turnTokenUsage;
    }
    return merged;
  }
  if (collection === 'providerThreads') {
    const merged: Json = { ...incoming };
    if (!Object.keys(record(merged.contextUsage)).length && Object.keys(record(existing.contextUsage)).length) {
      merged.contextUsage = existing.contextUsage;
    }
    return merged;
  }
  return incoming;
}

function upsertProjectionRow(entry: CachedProjection, collection: string, payload: Json): Json {
  const list = rows(entry.projection[collection]);
  const id = string(payload.id);
  const index = list.findIndex(row => string(row.id) === id);
  const row = index >= 0 ? mergeProjectionRow(collection, list[index]!, payload) : payload;
  if (index >= 0) list[index] = row;
  else list.push(row);
  entry.projection[collection] = list;
  return row;
}

function hasCompletedRunTokenUsage(entry: CachedProjection, runPayload: Json): boolean {
  const runId = string(runPayload.id);
  const activeAttemptId = string(runPayload.activeAttemptId);
  const attemptIds = new Set<string>(activeAttemptId ? [activeAttemptId] : []);
  const turnIds = new Set<string>();
  for (const attempt of rows(entry.projection.attempts)) {
    if (string(attempt.runId) !== runId) continue;
    const aid = string(attempt.id);
    if (aid) attemptIds.add(aid);
    const tid = string(attempt.providerTurnId);
    if (tid) turnIds.add(tid);
  }
  return rows(entry.projection.providerTurns).some(turn =>
    (turnIds.has(string(turn.id)) || attemptIds.has(string(turn.runAttemptId))) &&
    Object.keys(record(turn.tokenUsage)).length > 0,
  );
}

export class ProjectionCache {
  #watchedThreads = new Map<string, number>();
  #history = new Map<string, { cursor: string } & ThreadHistory>();
  #projections = new Map<string, CachedProjection>();

  watchedThreadIds(): IterableIterator<string> {
    return this.#watchedThreads.keys();
  }

  watchedSequence(threadId: string): number | undefined {
    return this.#watchedThreads.get(threadId);
  }

  setWatched(threadId: string, sequence: number): void {
    if (this.#watchedThreads.has(threadId)) this.#watchedThreads.set(threadId, sequence);
  }

  watch(threadId: string, sequence: number): string | undefined {
    const prevWatched = this.#watchedThreads.get(threadId);
    this.#watchedThreads.delete(threadId);
    this.#watchedThreads.set(threadId, prevWatched === undefined ? sequence : Math.max(prevWatched, sequence));
    if (this.#watchedThreads.size > 64) {
      const oldest = this.#watchedThreads.keys().next().value;
      if (oldest !== undefined) {
        this.#watchedThreads.delete(oldest);
        this.#projections.delete(oldest);
        this.#history.delete(oldest);
        return oldest;
      }
    }
    return undefined;
  }

  getProjection(threadId: string): CachedProjection | undefined {
    return this.#projections.get(threadId);
  }

  setProjection(threadId: string, entry: CachedProjection): void {
    this.#projections.delete(threadId);
    this.#projections.set(threadId, entry);
    if (this.#projections.size > 64) {
      const oldest = this.#projections.keys().next().value;
      if (oldest !== undefined) this.#projections.delete(oldest);
    }
  }

  deleteProjection(threadId: string): void {
    this.#projections.delete(threadId);
  }

  getHistory(threadId: string): ({ cursor: string } & ThreadHistory) | undefined {
    return this.#history.get(threadId);
  }

  setHistory(threadId: string, cursor: string, result: ThreadHistory): void {
    this.#history.delete(threadId);
    this.#history.set(threadId, { cursor, ...result });
    if (this.#history.size > 64) {
      const oldest = this.#history.keys().next().value;
      if (oldest !== undefined) this.#history.delete(oldest);
    }
  }

  deleteHistory(threadId: string): void {
    this.#history.delete(threadId);
  }

  clearOnDisconnect(): void {
    this.#projections.clear();
    this.#history.clear();
  }

  applySnapshot(threadId: string, value: Json, sequence: number): void {
    this.#history.delete(threadId);
    const incoming = record(value.projection);
    if (record(incoming.thread).id === threadId) {
      this.setProjection(threadId, {
        sequence,
        projection: incoming,
        historyCursor: optional(value.historyCursor),
        hasMoreHistory: value.hasMoreHistory === true,
      });
    }
  }

  // Merge one thread event into the cached projection. 'ignored' keeps the
  // cached snapshot untouched and must not wake the synchronization loop;
  // 'invalidate' drops the cache so the next snapshot() refetches from HTTP.
  applyEvent(threadId: string, event: Json, sequence?: number): 'applied' | 'ignored' | 'invalidate' {
    const type = string(event.type);
    const entry = this.#projections.get(threadId);
    if (projectionNoise.has(type)) {
      if (entry && sequence !== undefined) entry.sequence = Math.max(entry.sequence, sequence);
      return 'ignored';
    }
    const payload = record(event.payload);
    if (type === 'checkpoint.rollback-requested') {
      this.#history.delete(threadId);
      this.#projections.delete(threadId);
      return 'invalidate';
    }
    if (!entry) return 'invalidate';
    if (sequence !== undefined && sequence < entry.sequence) {
      this.#projections.delete(threadId);
      return 'invalidate';
    }
    if (type === 'thread.updated') {
      entry.projection.thread = { ...record(entry.projection.thread), ...payload };
    } else {
      const collection = projectionCollections[type];
      if (!collection || !string(payload.id)) {
        this.#projections.delete(threadId);
        return 'invalidate';
      }
      const stored = upsertProjectionRow(entry, collection, payload);
      if (collection === 'turnItems') {
        const visible = rows(entry.projection.visibleTurnItems);
        const index = visible.findIndex(row => row.sourceThreadId === threadId && row.visibility === 'local' &&
          string(record(row.item).id) === string(payload.id));
        const existing = index >= 0 ? visible[index] : undefined;
        if (existing) existing.item = payload;
        else if (payload.threadId === threadId) {
          visible.push({ sourceThreadId: threadId, visibility: 'local', item: payload });
        }
        entry.projection.visibleTurnItems = visible;
      } else if (
        (type === 'provider-turn.updated' && payload.status === 'completed' && !Object.keys(record(stored.tokenUsage)).length) ||
        (type === 'run.updated' && payload.status === 'completed' && !hasCompletedRunTokenUsage(entry, stored))
      ) {
        this.#projections.delete(threadId);
        return 'invalidate';
      }
    }
    if (sequence !== undefined) entry.sequence = Math.max(entry.sequence, sequence);
    return 'applied';
  }
}
