import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket, { type RawData } from 'ws';
import { readSecret } from './config.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseProviderUsageLimits, type ProviderUsageLimits } from './usage-limits.js';
import { RunStreamTracker } from './t3-metrics.js';
import { ProjectionCache, type ThreadHistory } from './t3-projection-cache.js';
import {
  approvedDecisions,
  bodyOmitted,
  buildThreadSnapshot,
  effortDescriptor,
  extractSubagentActivity,
  localMessageRows,
  localTurnItems,
  providerNames,
  toQueueRuns,
  toThread,
} from './t3-projection.js';
import {
  UncertainWriteError,
  type Attachment,
  type CreateThreadOptions,
  type Json,
  type PendingRequest,
  type ProjectBranch,
  type QueueAction,
  type QueueRun,
  type SessionChoices,
  type SubagentActivity,
  type Submission,
  type T3Port,
  type ThreadInfo,
  type ThreadSnapshot,
} from './types.js';

const execFileAsync = promisify(execFile);
const MAX_PROJECT_BRANCHES = 30;
const GIT_BRANCH_TIMEOUT_MS = 5_000;

export async function listLocalGitBranches(workspaceRoot: string): Promise<ProjectBranch[]> {
  if (!workspaceRoot) return [];
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'git',
      ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(HEAD)%09%(symref)', 'refs/heads', 'refs/remotes'],
      { cwd: workspaceRoot, timeout: GIT_BRANCH_TIMEOUT_MS, maxBuffer: 512 * 1024 },
    ));
  } catch {
    return [];
  }
  let remoteDefaultRef = '';
  const entries: { refname: string; name: string; isRemote: boolean; isCurrent: boolean }[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const [refname = '', head = '', symref = ''] = line.split('\t');
    if (refname.startsWith('refs/remotes/') && refname.endsWith('/HEAD')) {
      if (symref.startsWith('refs/remotes/') && (!remoteDefaultRef || refname === 'refs/remotes/origin/HEAD')) {
        remoteDefaultRef = symref;
      }
      continue;
    }
    if (refname.startsWith('refs/heads/')) {
      entries.push({ refname, name: refname.slice('refs/heads/'.length), isRemote: false, isCurrent: head === '*' });
    } else if (refname.startsWith('refs/remotes/')) {
      entries.push({ refname, name: refname.slice('refs/remotes/'.length), isRemote: true, isCurrent: false });
    }
  }
  if (!entries.length) return [];
  const defaultRef = (remoteDefaultRef && entries.some(entry => entry.refname === remoteDefaultRef) ? remoteDefaultRef : '')
    || entries.find(entry => !entry.isRemote && (entry.name === 'main' || entry.name === 'master'))?.refname
    || entries.find(entry => entry.isCurrent)?.refname
    || entries[0]!.refname;
  const rank = (entry: { refname: string; isCurrent: boolean }) =>
    entry.refname === defaultRef ? 0 : entry.isCurrent ? 1 : 2;
  return [...entries]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, MAX_PROJECT_BRANCHES)
    .map(entry => ({
      name: entry.name,
      isRemote: entry.isRemote,
      ...(entry.refname === defaultRef ? { isDefault: true } : {}),
      ...(entry.isCurrent ? { isCurrent: true } : {}),
    }));
}

const protocol = '2';
const nativeImageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MiB = 1024 * 1024;
const source = { createdBy: 'user', creationSource: 'web' };

interface Options {
  origin: string;
  tokenFile?: string;
  token?: string;
  timeoutMs?: number;
}

type SessionInfo = { version: string; environmentId: string };
type PendingRpc = {
  tag: string;
  write: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Subscription = { threadId?: string };

class T3Error extends Error {
  constructor(operation: string, detail: string) {
    super(`T3 ${operation}: ${detail}`);
  }
}

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const number = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
const optional = (value: unknown): string | undefined => string(value) || undefined;

export class T3Client implements T3Port {
  readonly #origin: string;
  readonly #timeout: number;
  readonly #options: Options;
  #closed = false;
  #socket?: WebSocket;
  #opening?: Promise<void>;
  #identity?: SessionInfo;
  #nextId = 0;
  #retryTimer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #lastFrame = 0;
  #retryDelay = 500;
  #pending = new Map<string, PendingRpc>();
  #subscriptions = new Map<string, Subscription>();
  #listeners = new Set<(threadId?: string) => void>();
  #shellSequence?: number;
  readonly #cache = new ProjectionCache();
  #lagRetryAt = new Map<string, number>();
  #lagRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #projects = new Map<string, Json>();
  #sideChatParents = new Map<string, string>();
  #itemBodies = new Map<string, { revision: string; item: Json }>();
  #subagentActivities = new Map<string, { value?: SubagentActivity; fetchedAt: number; settled: boolean; revision?: string; failed?: true }>();
  #providerLabels = new Map<string, string>();
  #modelLabels = new Map<string, string>();
  #providerUsageLimits = new Map<string, ProviderUsageLimits>();
  readonly #streamTracker = new RunStreamTracker();
  readonly #bootedAt = Date.now();
  #catalogReadAt = 0;
  #catalogLoading?: Promise<void>;
  #limitsRefreshAt = 0;
  #limitsRefreshing = false;

  constructor(options: Options) {
    this.#options = options;
    let url: URL;
    try { url = new URL(options.origin); }
    catch { throw new T3Error('configuration', 'invalid server origin'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
      throw new T3Error('configuration', 'origin must be an HTTP(S) origin without credentials');
    }
    this.#origin = url.origin;
    this.#timeout = options.timeoutMs ?? 10_000;
  }

  #token(): string {
    try {
      const value = this.#options.tokenFile ? readSecret(this.#options.tokenFile) : this.#options.token?.trim();
      if (!value || !/^[!-~]+$/.test(value)) throw new Error();
      return value;
    } catch {
      throw new T3Error('authentication', 'cannot read the configured bearer credential');
    }
  }

  async #fetch(path: string, label: string, options: RequestInit = {}, authenticated = true): Promise<Response> {
    const headers = new Headers(options.headers);
    if (authenticated) {
      headers.set('Authorization', `Bearer ${this.#token()}`);
      headers.set('x-t3-orchestration-protocol', protocol);
    }
    let response: Response;
    try {
      response = await fetch(new URL(path, this.#origin), {
        ...options,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeout),
      });
    } catch {
      throw new T3Error(label, 'HTTP request failed');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new T3Error(label, `HTTP ${response.status}`);
    }
    return response;
  }

  async #json(path: string, label: string, options?: RequestInit, authenticated?: boolean): Promise<Json> {
    const response = await this.#fetch(path, label, options, authenticated);
    try {
      return record(await response.json());
    } catch {
      throw new T3Error(label, 'invalid JSON response');
    }
  }

  async info(): Promise<SessionInfo> {
    const data = await this.#json('/.well-known/t3/environment', 'environment', undefined, false);
    const environmentId = string(data.environmentId);
    const serverVersion = string(data.serverVersion) || 'unknown';
    const actualProtocol = data.orchestrationProtocolVersion === undefined ? 'unknown' : String(data.orchestrationProtocolVersion);
    if (actualProtocol !== protocol || !environmentId) {
      throw new T3Error('environment', `expected orchestration protocol ${protocol} (got protocol ${actualProtocol}, server ${serverVersion})`);
    }
    if (this.#identity && this.#identity.environmentId !== environmentId) {
      throw new T3Error('environment', 'server identity changed');
    }
    this.#identity = { version: serverVersion, environmentId };
    return this.#identity;
  }

  connect(): Promise<void> {
    if (this.#closed) return Promise.reject(new T3Error('connection', 'client closed'));
    if (this.#socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (!this.#opening) {
      this.#opening = this.#open().finally(() => { this.#opening = undefined; });
    }
    return this.#opening;
  }

  async #open(): Promise<void> {
    await this.info();
    const data = await this.#json('/api/auth/websocket-ticket/rpc', 'authentication', { method: 'POST' });
    const ticket = string(data.ticket);
    if (!ticket) throw new T3Error('authentication', 'missing RPC ticket');
    if (this.#closed) throw new T3Error('connection', 'client closed');
    if (this.#socket) this.#teardownSocket(this.#socket, false);
    const url = new URL('/ws', this.#origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('orchestrationProtocol', protocol);
    url.searchParams.set('wsTicket', ticket);
    const socket = new WebSocket(url, { handshakeTimeout: this.#timeout, perMessageDeflate: false });
    this.#socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.on('error', () => reject(new T3Error('connection', 'WebSocket disconnected')));
      socket.once('close', () => reject(new T3Error('connection', 'WebSocket closed')));
      socket.on('message', data => this.#receive(socket, data));
      socket.once('close', () => this.#disconnected(socket));
    });
    if (socket !== this.#socket || this.#closed) throw new T3Error('connection', 'WebSocket closed');
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryDelay = 500;
    this.#lastFrame = Date.now();
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = setInterval(() => {
      if (Date.now() - this.#lastFrame > 45_000) {
        socket.terminate();
      } else {
        this.#sendFrame(socket, { _tag: 'Ping' });
      }
    }, 15_000);
    this.#heartbeat.unref();
    this.#subscribe();
    for (const threadId of this.#cache.watchedThreadIds()) this.#subscribe(threadId);
    this.#notify();
  }

  #sendFrame(socket: WebSocket, value: Json) {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(value), error => {
        if (error) socket.terminate();
      });
    } catch {
      socket.terminate();
    }
  }

  #teardownSocket(socket: WebSocket, reconnect: boolean) {
    if (this.#socket === socket) this.#socket = undefined;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#subscriptions.clear();
    this.#clearLagRetries();
    this.#cache.clearOnDisconnect();
    for (const [id, entry] of this.#subagentActivities) {
      if (!entry.settled) this.#subagentActivities.delete(id);
    }
    this.#rejectPending();
    try { socket.terminate(); } catch { /* ignore */ }
    if (reconnect && !this.#closed) this.#scheduleReconnect();
  }

  #disconnected(socket: WebSocket) {
    if (this.#socket !== socket) return;
    this.#teardownSocket(socket, true);
  }

  #rejectPending() {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(pending.write
        ? new UncertainWriteError(pending.tag)
        : new T3Error(pending.tag, 'WebSocket disconnected'));
    }
    this.#pending.clear();
  }

  #scheduleReconnect() {
    if (this.#retryTimer || this.#closed) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      this.#retryDelay = Math.min(this.#retryDelay * 2, 15_000);
      void this.connect().catch(() => this.#scheduleReconnect());
    }, this.#retryDelay);
    this.#retryTimer.unref();
  }

  #notify(threadId?: string) {
    for (const listener of this.#listeners) listener(threadId);
  }

  #hasThreadSubscription(threadId: string): boolean {
    return this.#socket?.readyState === WebSocket.OPEN &&
      [...this.#subscriptions.values()].some(subscription => subscription.threadId === threadId);
  }

  #clearLagRetry(threadId: string) {
    this.#lagRetryAt.delete(threadId);
    const timer = this.#lagRetryTimers.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.#lagRetryTimers.delete(threadId);
    }
  }

  #clearLagRetries() {
    this.#lagRetryAt.clear();
    for (const timer of this.#lagRetryTimers.values()) clearTimeout(timer);
    this.#lagRetryTimers.clear();
  }

  #unsubscribe(threadId: string) {
    this.#clearLagRetry(threadId);
    const socket = this.#socket;
    for (const [id, subscription] of this.#subscriptions) {
      if (subscription.threadId === threadId) {
        this.#subscriptions.delete(id);
        if (socket && socket.readyState === WebSocket.OPEN) {
          this.#sendFrame(socket, { _tag: 'Interrupt', requestId: id, interruptors: [] });
        }
      }
    }
  }

  #subscribe(threadId?: string) {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if ([...this.#subscriptions.values()].some(subscription => subscription.threadId === threadId)) return;
    const id = String(++this.#nextId);
    const cursor = threadId === undefined ? this.#shellSequence : this.#cache.watchedSequence(threadId);
    const payload = {
      ...(threadId === undefined ? {} : { threadId, acceptBoundedSnapshot: true }),
      ...(cursor === undefined ? {} : { afterSequence: cursor }),
      requestCompletionMarker: true,
    };
    this.#subscriptions.set(id, { threadId });
    this.#sendFrame(socket, {
      _tag: 'Request', id,
      tag: threadId === undefined ? 'orchestration.subscribeShell' : 'orchestration.subscribeThread',
      payload, headers: [],
    });
  }

  #receive(socket: WebSocket, data: RawData) {
    if (socket !== this.#socket) return;
    this.#lastFrame = Date.now();
    let frame: Json;
    try {
      const body = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      frame = record(JSON.parse(body.toString('utf8')));
    } catch {
      socket.terminate();
      return;
    }
    const requestId = String(frame.requestId ?? '');
    if (frame._tag === 'Chunk') {
      const subscription = this.#subscriptions.get(requestId);
      if (subscription) {
        let invalidated = false;
        for (const value of rows(frame.values)) {
          const sequence = value.kind === 'snapshot'
            ? (subscription.threadId === undefined ? record(value.snapshot).snapshotSequence : value.snapshotSequence)
            : value.sequence ?? value.throughSequence;
          if (typeof sequence === 'number') {
            const prior = subscription.threadId === undefined
              ? this.#shellSequence : this.#cache.watchedSequence(subscription.threadId);
            const cursor = value.kind === 'snapshot' ? sequence : Math.max(prior ?? 0, sequence);
            if (subscription.threadId === undefined) this.#shellSequence = cursor;
            else this.#cache.setWatched(subscription.threadId, cursor);
          }
          if (subscription.threadId === undefined) {
            if (value.kind !== 'synchronized' && value.kind !== 'cursor') invalidated = true;
            continue;
          }
          const threadId = subscription.threadId;
          if (value.kind === 'snapshot') {
            this.#cache.applySnapshot(threadId, value, typeof sequence === 'number' ? sequence : 0);
            invalidated = true;
          } else if (value.kind === 'event') {
            const event = record(value.event);
            this.#streamTracker.record(string(event.type), record(event.payload));
            const outcome = this.#cache.applyEvent(threadId, event, typeof sequence === 'number' ? sequence : undefined);
            if (outcome !== 'ignored') invalidated = true;
          } else if (value.kind !== 'synchronized' && value.kind !== 'cursor') {
            invalidated = true;
          }
        }
        if (invalidated) this.#notify(subscription.threadId);
      }
      this.#sendFrame(socket, { _tag: 'Ack', requestId });
    } else if (frame._tag === 'Exit') {
      const subscription = this.#subscriptions.get(requestId);
      if (subscription) {
        this.#subscriptions.delete(requestId);
        if (subscription.threadId !== undefined) this.#cache.deleteProjection(subscription.threadId);
        this.#notify(subscription.threadId);
        if (subscription.threadId === undefined) socket.terminate();
      }
      const pending = this.#pending.get(requestId);
      if (!pending) return;
      this.#pending.delete(requestId);
      clearTimeout(pending.timer);
      const exit = record(frame.exit);
      if (exit._tag === 'Success') pending.resolve(exit.value);
      else if (exit._tag === 'Failure' && rows(exit.cause).some(reason => reason._tag === 'Fail')) {
        pending.reject(new T3Error(pending.tag, 'command rejected by server'));
      } else {
        pending.reject(pending.write
          ? new UncertainWriteError(pending.tag)
          : new T3Error(pending.tag, 'RPC failed'));
      }
    } else if (frame._tag === 'Defect' || frame._tag === 'ClientProtocolError') {
      socket.terminate();
    }
  }

  async #rpc(tag: string, payload: Json, write = false): Promise<Json> {
    try {
      await this.connect();
    } catch (error) {
      // Preserve the durable write for retry when the connection failed before dispatch.
      if (write) throw new UncertainWriteError(tag);
      throw error;
    }
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw write ? new UncertainWriteError(tag) : new T3Error(tag, 'WebSocket unavailable');
    }
    const id = String(++this.#nextId);
    return await new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        if (!write) this.#sendFrame(socket, { _tag: 'Interrupt', requestId: id, interruptors: [] });
        reject(write ? new UncertainWriteError(tag) : new T3Error(tag, 'RPC timed out'));
      }, this.#timeout);
      this.#pending.set(id, {
        tag, write, timer, resolve: value => resolve(record(value)), reject,
      });
      this.#sendFrame(socket, { _tag: 'Request', id, tag, payload, headers: [] });
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#listeners.clear();
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#clearLagRetries();
    this.#rejectPending();
    this.#socket?.terminate();
  }

  onChange(listener: (threadId?: string) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async #shell(): Promise<Json> {
    const data = await this.#json('/api/orchestration/shell', 'threads');
    this.#projects = new Map(rows(data.projects).map(project => [string(project.id), project]));
    this.#sideChatParents = new Map([...rows(data.threads), ...rows(data.archivedThreads)].flatMap(thread => {
      const lineage = record(thread.lineage), id = optional(thread.id), parent = optional(lineage.parentThreadId);
      return id && parent && id !== parent && !thread.deletedAt && lineage.sideChat === true && lineage.relationshipToParent !== 'subagent' && lineage.workflowStep !== true ? [[id, parent] as const] : [];
    }));
    if (this.#shellSequence === undefined) this.#shellSequence = number(data.snapshotSequence);
    return data;
  }

  async threads(): Promise<ThreadInfo[]> {
    const data = await this.#shell();
    return [...rows(data.threads), ...rows(data.archivedThreads)].flatMap(value => {
      const lineage = record(value.lineage);
      if (lineage.relationshipToParent === 'subagent' || lineage.workflowStep === true || value.deletedAt) return [];
      const thread = toThread(value, this.#projects.get(string(value.projectId)) ?? {});
      return thread.id ? [thread] : [];
    });
  }

  async sessionCreationChoices(): Promise<SessionChoices> {
    await this.#shell();
    const config = await this.#rpc('server.getConfig', {});
    const providers = rows(config.providers).filter(entry => entry.enabled === true).map(entry => ({
      instanceId: string(entry.instanceId),
      displayName: string(entry.displayName) || string(entry.instanceId),
      models: rows(entry.models).map(model => ({
        slug: string(model.slug), name: string(model.name), isDefault: model.isDefault === true,
        effort: effortDescriptor(model),
      })).filter(model => model.slug),
      slashCommands: rows(entry.slashCommands).map(cmd => {
        const name = string(cmd.name).replace(/^\/+/, '');
        const description = optional(cmd.description);
        const hint = optional(record(cmd.input).hint);
        return {
          name,
          ...(description ? { description } : {}),
          ...(hint ? { hint } : {}),
        };
      }).filter(cmd => cmd.name),
    })).filter(provider => provider.instanceId && provider.models.length);
    const settings = record(config.settings);
    const defaults = record(settings.defaultModelSelection);
    return {
      projects: [...this.#projects.values()].map(project => {
        const envMode: 'local' | 'worktree' | undefined =
          project.defaultThreadEnvMode === 'local' || project.defaultThreadEnvMode === 'worktree'
            ? project.defaultThreadEnvMode : undefined;
        const workspaceRoot = optional(project.workspaceRoot);
        return {
          id: string(project.id),
          name: string(project.title) || string(record(project.repositoryIdentity).displayName),
          ...(envMode ? { defaultThreadEnvMode: envMode } : {}),
          ...(workspaceRoot ? { workspaceRoot } : {}),
        };
      }).filter(project => project.id),
      providers,
      favorites: rows(settings.favorites).map(favorite => ({
        provider: string(favorite.provider), model: string(favorite.model),
      })).filter(favorite => favorite.provider && favorite.model),
      defaultSelection: string(defaults.instanceId) && string(defaults.model)
        ? { instanceId: string(defaults.instanceId), model: string(defaults.model) } : undefined,
    };
  }

  async #historyProjection(path: string, threadId: string, snapshot: Json): Promise<ThreadHistory> {
    const first = optional(snapshot.historyCursor);
    if (snapshot.hasMoreHistory !== true || !first) {
      this.#cache.deleteHistory(threadId);
      return { messages: [], items: [], subagents: [] };
    }
    const cached = this.#cache.getHistory(threadId);
    if (cached?.cursor === first) return cached;
    const messages = new Map<string, Json>();
    const items = new Map<string, Json>();
    const subagents = new Map<string, Json>();
    const seen = new Set<string>();
    let cursor: string | undefined = first;
    while (cursor) {
      if (seen.has(cursor)) throw new T3Error('history', 'server repeated a history cursor');
      seen.add(cursor);
      const page = await this.#json(`${path}/history?cursor=${encodeURIComponent(cursor)}`, 'history');
      for (const message of [...localMessageRows(rows(page.items), threadId), ...rows(page.messages)]) {
        if (string(message.id)) messages.set(string(message.id), message);
      }
      for (const item of localTurnItems(rows(page.items), threadId)) {
        const id = string(item.id);
        if (id) items.set(id, item);
      }
      for (const agent of rows(page.subagents)) if (agent.threadId === threadId && string(agent.id)) subagents.set(string(agent.id), agent);
      cursor = page.hasMoreHistory === true ? optional(page.nextCursor) : undefined;
      if (page.hasMoreHistory === true && !cursor) throw new T3Error('history', 'missing next history cursor');
    }
    const result = { messages: [...messages.values()], items: [...items.values()], subagents: [...subagents.values()] };
    this.#cache.setHistory(threadId, first, result);
    return result;
  }

  async #loadProviderLabels(): Promise<void> {
    const now = Date.now();
    if (now - this.#catalogReadAt < 60000) return;
    if (this.#catalogLoading) return this.#catalogLoading;
    this.#catalogLoading = (async () => {
      try {
        const config = await this.#rpc('server.getConfig', {});
        const providers = rows(config.providers);
        this.#providerLabels = new Map(providers.map(p => [string(p.instanceId), providerNames[string(p.driver)] || string(p.displayName) || string(p.name) || string(p.driver) || string(p.instanceId)]));
        this.#modelLabels = new Map(providers.flatMap(provider => rows(provider.models).flatMap(model =>
          string(model.name) && string(model.slug) ? [[JSON.stringify([provider.instanceId, model.slug]), string(model.name)] as const] : [])));
        const limits = new Map<string, ProviderUsageLimits>();
        for (const provider of providers) {
          const id = string(provider.instanceId);
          const parsed = id ? parseProviderUsageLimits(provider) : undefined;
          if (id && parsed) limits.set(id, parsed);
        }
        try {
          const hookPath = process.env.T3_FEISHU_QUOTA_HOOK || join(homedir(), '.config', 't3-feishu', 'quota-hook.mjs');
          if (existsSync(hookPath)) {
            const hook = await import(pathToFileURL(hookPath).href) as {
              enrichProviderUsageLimits?: (providers: Json[], limits: Map<string, ProviderUsageLimits>) => Promise<void> | void;
            };
            await hook.enrichProviderUsageLimits?.(providers, limits);
          }
        } catch { /* Optional local quota hook is best-effort. */ }
        this.#providerUsageLimits = limits;
        this.#catalogReadAt = Date.now();
        if (!this.#limitsRefreshing && this.#catalogReadAt - this.#limitsRefreshAt >= 120000) {
          this.#limitsRefreshAt = this.#catalogReadAt;
          this.#limitsRefreshing = true;
          void this.#rpc('server.refreshProviders', { limitsOnly: true, fresh: false })
            .catch(() => { /* Background quota refresh is best-effort. */ })
            .finally(() => { this.#limitsRefreshing = false; });
        }
      } catch {
        // Short 15s backoff on catalog failure to avoid hammering server.getConfig on every snapshot.
        this.#catalogReadAt = Date.now() - 45000;
      }
    })().finally(() => { this.#catalogLoading = undefined; });
    return this.#catalogLoading;
  }

  async #turnItemBody(threadId: string, item: Json): Promise<Json> {
    if (!bodyOmitted(item)) return item;
    const key = JSON.stringify([threadId, item.id]), revision = JSON.stringify([item.runId, item.updatedAt, item.status]);
    const cached = this.#itemBodies.get(key);
    if (cached?.revision === revision) return cached.item;
    try {
      const full = record((await this.#rpc('orchestration.getTurnItem', { threadId, itemId: item.id })).item);
      if (full.id === item.id && full.threadId === threadId && full.runId === item.runId && full.type === item.type &&
          !bodyOmitted(full) && !(Date.parse(string(full.updatedAt)) < Date.parse(string(item.updatedAt))) &&
          (item.type !== 'reasoning' || typeof full.text === 'string')) {
        if (item.type === 'reasoning' ? full.streaming === false :
            ['completed', 'failed', 'declined', 'cancelled'].includes(string(full.status))) {
          this.#itemBodies.set(key, { revision, item: full });
          if (this.#itemBodies.size > 4096) this.#itemBodies.delete(this.#itemBodies.keys().next().value!);
        }
        return full;
      }
    } catch { /* Keep the preview, disclose missing detail and retry next poll. */ }
    return item;
  }

  async snapshot(threadId: string): Promise<ThreadSnapshot> {
    const path = `/api/orchestration/threads/${encodeURIComponent(threadId)}`;
    // A live WebSocket subscription keeps an incrementally patched projection;
    // reuse it instead of refetching the near-1MB bounded JSON every poll.
    const cached = this.#hasThreadSubscription(threadId) ? this.#cache.getProjection(threadId) : undefined;
    const data = cached ? {
      snapshotSequence: cached.sequence,
      projection: cached.projection,
      ...(cached.historyCursor === undefined ? {} : { historyCursor: cached.historyCursor }),
      ...(cached.hasMoreHistory ? { hasMoreHistory: true } : {}),
    } : await this.#json(`${path}/bounded`, 'thread snapshot');
    const sequence = number(data.snapshotSequence);
    const projection = record(data.projection);
    const rawThread = record(projection.thread);
    if (rawThread.id !== threadId) throw new T3Error('thread snapshot', 'missing thread');
    if (!cached) {
      const watched = this.#cache.watchedSequence(threadId);
      if (watched === undefined || sequence >= watched) {
        this.#clearLagRetry(threadId);
        this.#cache.setProjection(threadId, {
          sequence, projection,
          historyCursor: optional(data.historyCursor),
          hasMoreHistory: data.hasMoreHistory === true,
        });
      } else {
        const now = Date.now();
        const elapsed = now - (this.#lagRetryAt.get(threadId) ?? 0);
        if (elapsed >= 2_000) {
          this.#clearLagRetry(threadId);
          this.#lagRetryAt.set(threadId, now);
          this.#notify(threadId);
        } else if (!this.#lagRetryTimers.has(threadId)) {
          const timer = setTimeout(() => {
            this.#lagRetryTimers.delete(threadId);
            this.#lagRetryAt.set(threadId, Date.now());
            this.#notify(threadId);
          }, 2_000 - elapsed);
          timer.unref();
          this.#lagRetryTimers.set(threadId, timer);
        }
      }
    }
    const evicted = this.#cache.watch(threadId, sequence);
    if (evicted !== undefined) this.#unsubscribe(evicted);
    this.#subscribe(threadId);

    const projectId = string(rawThread.projectId);
    if (!this.#projects.has(projectId)) await this.#shell();
    const thread = toThread(rawThread, this.#projects.get(projectId) ?? {});
    const history = await this.#historyProjection(path, threadId, data);
    await this.#loadProviderLabels();
    return buildThreadSnapshot({
      threadId,
      thread,
      sequence,
      projection,
      history,
      sideChatParents: this.#sideChatParents,
      providerLabels: this.#providerLabels,
      modelLabels: this.#modelLabels,
      providerUsageLimits: this.#providerUsageLimits,
      streamMetricsByRun: this.#streamTracker.metrics,
      bootedAt: this.#bootedAt,
      credentials: [this.#token()],
      resolveItemBody: item => this.#turnItemBody(threadId, item),
    });
  }

  async subagentActivity(childThreadId: string, options?: { settled?: boolean; revision?: string }): Promise<SubagentActivity | undefined> {
    const cached = this.#subagentActivities.get(childThreadId);
    const now = Date.now();
    const settledHit = Boolean(
      cached?.settled && options?.settled === true && (!options.revision || cached.revision === options.revision),
    );
    const freshHit = Boolean(
      cached && !cached.settled && now - cached.fetchedAt < 12_000 && (!options?.settled || cached.failed),
    );
    if (cached && (settledHit || freshHit)) {
      this.#subagentActivities.delete(childThreadId);
      this.#subagentActivities.set(childThreadId, cached);
      return cached.value;
    }
    const remember = (entry: { value?: SubagentActivity; fetchedAt: number; settled: boolean; revision?: string; failed?: true }) => {
      this.#subagentActivities.delete(childThreadId);
      this.#subagentActivities.set(childThreadId, entry);
      if (this.#subagentActivities.size > 256) {
        const oldest = this.#subagentActivities.keys().next().value;
        if (oldest !== undefined) this.#subagentActivities.delete(oldest);
      }
    };
    try {
      const data = await this.#json(
        `/api/orchestration/threads/${encodeURIComponent(childThreadId)}/bounded`,
        'subagent activity',
      );
      const value = extractSubagentActivity(record(data.projection), [this.#token()]);
      remember({ value, fetchedAt: Date.now(), settled: options?.settled === true, revision: options?.revision });
      return value;
    } catch (error) {
      // 终态子线程若已不存在（HTTP 404），按终态缓存空值，避免反复重试。
      const permanentMissing = options?.settled === true && error instanceof T3Error && /\bHTTP 404\b/.test(error.message);
      remember({
        value: undefined,
        fetchedAt: Date.now(),
        settled: permanentMissing,
        revision: permanentMissing ? options?.revision : undefined,
        failed: true,
      });
      return undefined;
    }
  }

  async #dispatch(payload: Json): Promise<void> {
    await this.#rpc('orchestration.dispatchCommand', payload, true);
  }

  async send(threadId: string, submission: Submission): Promise<void> {
    await this.#dispatch({
      ...source, type: 'message.dispatch',
      threadId, commandId: submission.commandId, messageId: submission.messageId,
      text: submission.text,
      attachments: submission.attachments.map(attachment => attachment.reference),
      dispatchMode: { type: 'queue_after_active' },
      explicitQueue: true,
    });
  }

  #assetPath(path: unknown, prefix: string): string {
    if (typeof path !== 'string' || !path.startsWith(prefix)) {
      throw new T3Error('attachment', 'invalid signed asset path');
    }
    const url = new URL(path, this.#origin);
    if (url.origin !== this.#origin || !url.pathname.startsWith(prefix) || url.search || url.hash) {
      throw new T3Error('attachment', 'invalid signed asset path');
    }
    return url.pathname;
  }

  async upload(_threadId: string, bytes: Uint8Array, name: string, mimeType: string): Promise<Attachment> {
    const normalizedMime = mimeType.toLowerCase().split(';')[0]?.trim() || 'application/octet-stream';
    const type = nativeImageTypes.has(normalizedMime) ? 'image' : 'file';
    if (!bytes.byteLength || bytes.byteLength > (type === 'image' ? 10 : 50) * MiB) {
      throw new T3Error('attachment', 'file exceeds the supported size or is empty');
    }
    const metadata = { type, name, mimeType: normalizedMime, sizeBytes: bytes.byteLength };
    const slot = await this.#rpc('attachments.createUploadUrl', metadata);
    const id = string(slot.attachmentId);
    const path = this.#assetPath(slot.relativeUrl, '/api/attachments/upload/');
    if (!id) throw new T3Error('attachment', 'missing upload identifier');
    await this.#fetch(path, 'upload', {
      method: 'POST', headers: { 'Content-Type': normalizedMime }, body: Buffer.from(bytes),
    }, false);
    return { ...metadata, id, reference: { ...metadata, id } };
  }

  async download(_threadId: string, attachment: Attachment, maxBytes: number): Promise<Uint8Array> {
    if (attachment.sizeBytes > maxBytes) throw new T3Error('attachment', 'file exceeds the configured size limit');
    const result = await this.#rpc('assets.createUrl', { resource: {
      _tag: 'attachment', attachmentId: attachment.id,
      fileName: attachment.name, mimeType: attachment.mimeType, disposition: 'attachment',
    } });
    const response = await this.#fetch(this.#assetPath(result.relativeUrl, '/api/assets/'), 'download', {}, false);
    const reader = response.body?.getReader();
    if (!reader) throw new T3Error('attachment', 'missing download body');
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) throw new T3Error('attachment', 'file exceeds the configured size limit');
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof T3Error) throw error;
      throw new T3Error('attachment', 'download failed');
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, length);
  }

  async stop(threadId: string, runId: string, commandId: string): Promise<void> {
    await this.#dispatch({ type: 'run.interrupt', threadId, runId, commandId, holdQueue: true });
  }

  async stopSubagent(threadId: string, commandId: string): Promise<void> {
    // T3's own Stop uses this for detached work even with no active run.
    await this.#dispatch({ type: 'thread.stop', threadId, commandId });
  }

  async queueAction(threadId: string, runId: string, action: QueueAction, commandId: string): Promise<void> {
    const command = action.kind === 'steer'
      ? { type: 'queued-message.promote-to-steer', queuedRunId: runId, targetRunId: action.targetRunId }
      : { type: action.kind === 'start' ? 'queued-run.start' : 'queued-run.cancel', runId };
    await this.#dispatch({ ...command, threadId, commandId });
  }

  async removedQueueRuns(threadId: string, runIds: string[]): Promise<QueueRun[]> {
    // Bounded snapshots omit runs cancelled before they ever executed.
    const data = await this.#json(`/api/orchestration/threads/${encodeURIComponent(threadId)}`, 'queue reconciliation');
    const projection = record(data.projection);
    if (record(projection.thread).id !== threadId) throw new T3Error('queue reconciliation', 'missing thread');
    const requested = new Set(runIds);
    return toQueueRuns(rows(projection.runs).filter(run => requested.has(string(run.id)) &&
      (run.status === 'cancelled' || run.status === 'rolled_back')));
  }

  async respond(threadId: string, request: PendingRequest, response: {
    decision?: string; answers?: Record<string, string[]>;
  }, commandId: string): Promise<void> {
    const common = { type: 'runtime-request.respond', threadId, requestId: request.id, commandId };
    if (request.kind === 'approval') {
      const decision = response.decision;
      if (!decision || !request.decisions.includes(decision) || !approvedDecisions.has(decision)) {
        throw new T3Error('approval', 'decision is not available');
      }
      await this.#dispatch({ ...common, decision });
      return;
    }
    if (!response.answers) throw new T3Error('question', 'missing answers');
    const answers: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
    for (const question of request.questions) {
      const supplied = response.answers[question.id];
      if (!supplied?.length) continue;
      const raw = rows(request.raw.questions).find(candidate => candidate.id === question.id);
      const values = supplied.map(value => {
        const option = rows(raw?.options).find(candidate => candidate.label === value);
        return optional(option?.value) ?? value;
      });
      const first = values[0];
      if (first !== undefined) answers[question.id] = question.multiple ? values : first;
    }
    await this.#dispatch({ ...common, answers });
  }

  async fork(threadId: string, newThreadId: string, commandId: string): Promise<void> {
    await this.#dispatch({
      ...source, type: 'thread.fork', commandId, sourceThreadId: threadId,
      targetThreadId: newThreadId, sourcePoint: { type: 'latest_stable' }, sideChat: true, title: 'Side chat',
    });
  }

  async listBranches(projectId: string): Promise<ProjectBranch[]> {
    if (!this.#projects.has(projectId)) await this.#shell();
    const workspaceRoot = optional(this.#projects.get(projectId)?.workspaceRoot);
    return workspaceRoot ? listLocalGitBranches(workspaceRoot) : [];
  }

  async create(
    projectId: string,
    threadId: string,
    title: string,
    provider: string,
    commandId: string,
    model?: string,
    effort?: string,
    options?: CreateThreadOptions,
  ): Promise<void> {
    if (!this.#projects.has(projectId)) await this.#shell();
    const project = this.#projects.get(projectId);
    if (!project) throw new T3Error('thread creation', 'unknown project');
    const config = await this.#rpc('server.getConfig', {});
    const providers = rows(config.providers).filter(entry => entry.enabled === true);
    const providerAliases: Record<string, string> = { agy: 'antigravity', claude: 'claudeAgent' };
    const wanted = providerAliases[provider.toLowerCase()] ?? provider.toLowerCase();
    const selection = record(project.defaultModelSelection);
    const picked = providers.find(entry => entry.instanceId === provider) ??
      providers.find(entry => entry.driver === wanted && entry.instanceId === selection.instanceId) ??
      providers.find(entry => entry.driver === wanted || entry.instanceId === wanted);
    const instanceId = string(picked?.instanceId);
    if (!instanceId) throw new T3Error('thread creation', 'requested provider is not enabled');
    const models = rows(picked?.models);
    if (!model || !models.some(entry => string(entry.slug) === model)) {
      model = (selection.instanceId === instanceId ? string(selection.model) : '') ||
        string(models.find(entry => entry.isDefault === true)?.slug) || string(models[0]?.slug);
    }
    if (!model) throw new T3Error('thread creation', 'requested provider has no available model');
    // Apply the requested reasoning level only when the chosen model offers it.
    const descriptor = effort ? effortDescriptor(models.find(entry => string(entry.slug) === model) ?? {}) : undefined;
    const level = descriptor?.choices.some(choice => choice.id === effort) ? { id: descriptor.id, value: effort } : undefined;
    const base = selection.instanceId === instanceId && selection.model === model ? selection : { instanceId, model };
    await this.#rpc('orchestration.launchThread', {
      commandId, threadId, projectId, title, creationSource: 'web',
      modelSelection: level ? { ...base, options: [level] } : base,
      runtimeMode: options?.runtimeMode ?? 'full-access',
      interactionMode: 'default',
      workspaceStrategy: options?.workspaceStrategy ?? { type: 'root' },
    }, true);
  }
}
