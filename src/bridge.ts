import { createHash, timingSafeEqual } from 'node:crypto';
import { readSecret, type Config } from './config.js';
import { Store, stableId, type Binding, type Inbox } from './store.js';
import { answeredCard, card, errorCode, errorFields, feishuSendBody, splitText, type CardImage } from './cards.js';
import { markdown, paginateBody } from './message-body.js';
import { CotDelivery } from './cot-delivery.js';
import { QueueFeedback } from './queue.js';
import { FeishuRateLimitError, type T3Port, type FeishuPort, type Incoming, type CardClick, type ThreadInfo, type ThreadSnapshot, type QueueAction, type Target, type Json } from './types.js';
import { applyReplyNotification, pendingReplyMention, replyFooter, steeredReplies, type ReplyFooter } from './reply-footer.js';
import { fullBodyFile, syncMessageMedia } from './media-sync.js';
import { activateTopic, allowedBinding, desktopSideKey, discover, discoverDesktopSides, enrichSubagents, managedGroupName, managedTopicKey, parentBindingId, syncSubagents, topicRoute } from './session-routing.js';
import { decisionLabel, handleClick, handleMessage, type ActionContext } from './bridge-actions.js';

export { decisionLabel } from './bridge-actions.js';

type Log = (event: string, detail?: Record<string, unknown>) => void;

export class Bridge {
  private readonly cot: CotDelivery;
  private readonly queue: QueueFeedback;
  private readonly ctx: ActionContext;
  private readonly topicGroups = new Map<string, boolean>();
  private readonly unauthorizedNoticeAt = new Map<string, number>();
  private running = false;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private stopped = false;
  // 事件驱动的增量调度状态：唤醒来源先记入标记，再由 drain 合并消费，
  // 避免 T3 事件或飞书输入白等下一次轮询。
  private readonly dirtyThreads = new Set<string>();
  private readonly activeBindings = new Set<string>();
  private readonly bodyStageCache = new Map<string, string>();
  private readonly lastSnapshots = new Map<string, ThreadSnapshot>();
  private readonly missingThreadBackoff = new Map<string, { until: number; failures: number }>();
  private fullSyncNeeded = false;
  private shellWake = false;
  private inboxWake = false;
  private pendingWorkWake = false;
  private lastFullSyncAt = 0;
  private lastShellSyncAt = 0;
  private lastThreadRunAt = 0;
  private lastPruneAt = 0;
  private flushScheduled = false;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private shellTimer?: ReturnType<typeof setTimeout>;
  private activeLoop?: Promise<void>;
  constructor(
    readonly config: Config, readonly store: Store, readonly t3: T3Port, readonly feishu: FeishuPort,
    private log: Log = () => {},
  ) {
    this.cot = new CotDelivery(store, feishu, (event, fields) => this.log(event, fields));
    this.queue = new QueueFeedback(store, feishu, log);
    this.ctx = {
      config: this.config,
      store: this.store,
      t3: this.t3,
      feishu: this.feishu,
      queue: this.queue,
      log: this.log,
      isTopicGroup: chatId => this.isTopicGroup(chatId),
      unauthorizedNoticeAt: this.unauthorizedNoticeAt,
      flush: () => this.flush(),
      onTopicActivated: this.onTopicActivated,
    };
    const app = this.store.meta('appId'); if (app && app !== config.feishu.appId) throw new Error('State belongs to another Feishu application');
    this.store.setMeta('appId', config.feishu.appId);
    const owner = this.store.meta('ownerId');
    if (config.feishu.ownerId) this.store.setMeta('ownerId', config.feishu.ownerId);
    else if (owner) { this.config.feishu.ownerId = owner; if (!this.config.feishu.allowedUsers.includes(owner)) this.config.feishu.allowedUsers.push(owner); }
  }
  private onTopicActivated = (threadId: string): void => {
    // 新激活的子 Agent / 侧聊话题立刻加入脏队列并唤醒同步，避免干等下一次定时全量轮询才推 CoT。
    this.activeBindings.add(threadId);
    this.dirtyThreads.add(threadId);
    if (this.timer) this.wake(true);
  };
  private async notifyStartupAlert(fingerprint: string, title: string, detail: string): Promise<void> {
    const ownerId = this.config.feishu.ownerId;
    if (!ownerId || !this.feishu.sendDirect) return;
    if (this.store.meta('startupAlertFingerprint') === fingerprint) return;
    try {
      await this.feishu.sendDirect(ownerId, card(title, detail), stableId('startup-alert', fingerprint));
      this.store.setMeta('startupAlertFingerprint', fingerprint);
      this.log('startup.alert.sent', { fingerprint });
    } catch (e) {
      this.log('startup.alert.failed', errorFields(e));
    }
  }
  private async clearStartupAlert(info: { version: string; environmentId: string }): Promise<void> {
    const prev = this.store.meta('startupAlertFingerprint');
    if (!prev) return;
    this.store.setMeta('startupAlertFingerprint', '');
    const ownerId = this.config.feishu.ownerId;
    if (!ownerId || !this.feishu.sendDirect) return;
    try {
      await this.feishu.sendDirect(
        ownerId,
        card('T3 连接已恢复', `t3-feishu 已重新连接到本地 T3（版本 \`${info.version}\`），消息与会话同步已恢复。`),
        stableId('startup-recovered', prev, String(Date.now())),
      );
      this.log('startup.alert.recovered');
    } catch (e) {
      this.log('startup.alert.recovery_failed', errorFields(e));
    }
  }
  async start(): Promise<void> {
    let info: { version: string; environmentId: string };
    try {
      info = await this.t3.info();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/expected orchestration protocol/i.test(msg)) {
        await this.notifyStartupAlert(
          `protocol:${msg}`,
          'T3 连接异常',
          `本地 T3 编排协议版本与当前 t3-feishu 不兼容，服务已暂停同步。\n\n- 原因：\`${msg}\`\n- 处理建议：请升级 t3-feishu 以适配新版 T3 协议（同一故障仅通知一次）。`,
        );
      }
      throw e;
    }
    const environment = this.store.meta('environmentId');
    if (environment && environment !== info.environmentId) {
      await this.notifyStartupAlert(
        `env:${info.environmentId}`,
        'T3 连接异常',
        `本地 T3 环境标识与历史状态库不一致，服务已拒绝启动以防串群。\n\n- 历史环境：\`${environment}\`\n- 当前环境：\`${info.environmentId}\``,
      );
      throw new Error('State belongs to another T3 environment');
    }
    this.store.setMeta('environmentId', info.environmentId);
    await this.t3.connect();
    await this.clearStartupAlert(info);
    await this.feishu.start(m => this.accept(m), c => this.acceptClick(c));
    // 保留 threadId：单个会话的 T3 变更只增量同步该会话，整体变更才触发全量。
    this.unsubscribe = this.t3.onChange((threadId) => { this.scheduleTick(threadId ? 'thread' : 'shell', threadId); });
    this.timer = setInterval(() => { this.scheduleTick('poll'); }, this.config.pollMs);
    await this.tick();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.unsubscribe?.();
    // Do not close SQLite while an in-flight effect still records its receipt.
    while (this.running) await new Promise(r => setTimeout(r, 25));
    await this.feishu.close(); await this.t3.close();
  }
  async accept(message: Incoming): Promise<void> {
    if (message.senderType !== 'bot' && message.appId === this.config.feishu.appId && !this.config.feishu.ownerId && message.isPrivate && this.config.feishu.pairingTokenFile) {
      const match = /^\/pair\s+(\S+)\s*$/.exec(message.text);
      if (match) {
        const digest = (text: string) => createHash('sha256').update(text).digest();
        if (timingSafeEqual(digest(match[1]!), digest(readSecret(this.config.feishu.pairingTokenFile)))) {
          this.store.setMeta('ownerId', message.senderId); this.config.feishu.ownerId = message.senderId; this.config.feishu.allowedUsers.push(message.senderId);
          // Do not persist the one-time pairing token in the inbox or a reply.
          message = { ...message, text: '/paired' };
        }
      }
    }
    if (!this.authorized(message)) { this.log('input.ignored', { messageId: message.id, reason: 'unauthorized' }); return; }
    if (!message.id) { this.log('input.ignored', { messageId: message.id, reason: 'invalid-or-oversized' }); return; }
    if (message.text.length > 48000 || message.resources.length > 8) {
      this.log('input.ignored', { messageId: message.id, reason: 'invalid-or-oversized' });
      if (message.isPrivate || message.mentioned) {
        this.store.stage(`oversized:${stableId('in', message.appId, message.id)}`, { chatId: message.chatId, rootId: message.rootId },
          card('T3 飞书', '消息过长或附件数量超过上限（最多 48,000 字 / 8 个附件），请精简或分批发送。'));
        if (this.timer) this.scheduleTick('inbox');
      }
      return;
    }
    const accepted = this.store.accept('message', stableId('in', message.appId, message.id), message);
    this.log('input.received', { messageId: message.id, chatId: message.chatId, accepted, mentioned: message.mentioned });
    // Only durable intake here. Platform ACK must not wait for T3 or Feishu I/O.
    // 运行态下新入站消息立即唤醒消费，不再等下一次轮询。
    if (accepted && this.timer) this.scheduleTick('inbox');
  }
  async acceptClick(click: CardClick): Promise<boolean> {
    if (!this.authorized(click)) { this.log('card.ignored', { reason: 'unauthorized' }); return false; }
    const accepted = this.store.accept('action', stableId('click', click.appId, click.id), click);
    this.log('card.received', { accepted, messageId: click.messageId });
    if (accepted && this.timer) this.scheduleTick('inbox');
    return true;
  }
  private authorized(event: Incoming | CardClick): boolean {
    if (event.appId !== this.config.feishu.appId) return false;
    if ('senderType' in event && event.senderType === 'bot') {
      const m = event as Incoming;
      return !m.isPrivate && m.mentioned && !!this.config.feishu.allowedBots?.some(b => b.openId === m.senderId && b.chatId === m.chatId && Date.parse(b.expiresAt) > Date.now());
    }
    if (this.config.feishu.allowedUsers.includes(event.senderId)) return true;
    if ('resources' in event) {
      const text = event.text.trim();
      const permitted = !text.startsWith('/') || /^\/notify(?:\s|$)/.test(text) || /^\/help(?:\s+\/?notify)?$/.test(text);
      if (event.isPrivate || !event.mentioned || !permitted) return false;
      if (this.store.isAllowedGroupMember(event.chatId, event.senderId)) return true;
      // 已绑定群内的人类 @机器人消息放行至异步消费层，以便：
      // 1) 在开启小群自动开放时按需查一次群人数并缓存；
      // 2) 未授权时在对应话题下回复简要提示卡片（不阻塞飞书事件 ACK）。
      return this.store.hasChatBinding(event.chatId);
    }
    const action = this.store.getAction(event.token);
    if (!action || action.chat_id !== event.chatId) return false;
    const openPolicy = this.store.groupOpenPolicy();
    if (openPolicy.enabled) {
      if (this.store.isAllowedGroupMember(event.chatId, event.senderId)) return true;
      const cachedCount = this.store.groupMemberCount(event.chatId);
      if (cachedCount !== undefined) return cachedCount <= openPolicy.maxMembers;
      return this.store.hasChatBinding(event.chatId);
    }
    return this.store.isAllowedGroupMember(event.chatId, event.senderId) &&
      (JSON.parse(action.payload) as { queue?: QueueAction }).queue?.kind === 'steer';
  }
  // 向后兼容的公开入口：直接调用仍执行完整一轮（消费 inbox + discover +
  // 全部未归档 bindings + flush），并刷新全量对账时钟。
  async tick(): Promise<void> {
    // 事件驱动的 drain 可能正在执行；先等它收尾（含其后续增量轮），
    // 再跑本轮，保证显式调用 await tick() 返回时 pending 工作全部完成。
    while (this.running && !this.stopped) {
      await this.activeLoop?.catch(() => {});
      if (this.running) await new Promise(resolve => setImmediate(resolve));
    }
    await this.round(true);
    if (this.hasPendingSchedule()) this.wake(this.inboxWake || this.fullSyncNeeded);
  }
  private hasPendingSchedule(): boolean {
    return this.inboxWake || this.shellWake || this.fullSyncNeeded || this.pendingWorkWake || this.dirtyThreads.size > 0;
  }
  // 运行中或已排队的唤醒只更新标记；空闲时用微任务合并触发一次 drain，
  // 保证同一时刻最多只有一个轮次在执行。
  private wake(immediate = true): void {
    if (this.stopped || this.running || this.flushScheduled) return;
    if (!immediate && !this.inboxWake && !this.fullSyncNeeded) {
      const wait = 200 - (Date.now() - this.lastThreadRunAt);
      if (wait > 0) {
        if (!this.debounceTimer) {
          this.debounceTimer = setTimeout(() => { this.debounceTimer = undefined; this.wake(true); }, wait);
          this.debounceTimer.unref();
        }
        return;
      }
    }
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined; }
    this.flushScheduled = true;
    const loop = (async () => { this.flushScheduled = false; await this.drain(); })();
    this.activeLoop = loop;
    loop.catch(() => {}).then(() => { if (this.activeLoop === loop) this.activeLoop = undefined; });
  }
  private scheduleTick(kind: 'inbox' | 'thread' | 'shell' | 'poll', threadId?: string): void {
    if (kind === 'inbox') this.inboxWake = true;
    else if (kind === 'thread' && threadId) this.dirtyThreads.add(threadId);
    else if (kind === 'shell') {
      // Shell 事件覆盖新会话发现与侧聊发现；采用 leading+trailing 节流，
      // 既不把高频推送放大成全量扫描，也不丢弃 2s 窗口内的新建会话通知。
      const elapsed = Date.now() - this.lastShellSyncAt;
      if (elapsed >= 2000) {
        this.shellWake = true;
      } else if (!this.shellTimer) {
        this.shellTimer = setTimeout(() => {
          this.shellTimer = undefined;
          if (this.stopped) return;
          this.shellWake = true;
          this.wake(true);
        }, 2000 - elapsed);
        this.shellTimer.unref();
        return;
      } else {
        return;
      }
    }
    else if (kind === 'poll') {
      // 定时器只做保底：距上次全量对账满两分钟才升级为全量，否则只同步
      // 仍活跃的会话或到期的重试/待发工作，避免限流/失败任务在空闲期冻结 2 分钟。
      const now = Date.now();
      if (now - this.lastFullSyncAt >= 120_000) this.fullSyncNeeded = true;
      else {
        for (const id of this.activeBindings) this.dirtyThreads.add(id);
        if (this.store.hasPendingWork(now) || this.queue.hasPendingReactions()) this.pendingWorkWake = true;
      }
    }
    // 飞书入站与全量对账立刻唤醒；高频流式 thread 变更做 200ms leading+trailing 合并，
    // 兼顾首帧零延迟与流式期 CPU 控制。
    this.wake(kind !== 'thread');
  }
  private async drain(): Promise<void> {
    for (let rounds = 0; rounds < 8; rounds++) {
      if (this.stopped || this.running) break;
      if (!this.hasPendingSchedule()) break;
      await this.round(this.fullSyncNeeded, this.lastFullSyncAt > 0);
    }
    if (!this.stopped && this.hasPendingSchedule()) {
      this.wake(this.inboxWake || this.fullSyncNeeded);
    }
  }
  private async round(full: boolean, skipSettled = false): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      if (full) {
        this.inboxWake = false; this.shellWake = false; this.fullSyncNeeded = false; this.pendingWorkWake = false; this.dirtyThreads.clear();
        await this.fullRound(skipSettled);
        const now = Date.now();
        this.lastFullSyncAt = now;
        this.lastShellSyncAt = now;
        if (now - this.lastPruneAt >= 3_600_000) {
          this.store.pruneExpired(now);
          this.lastPruneAt = now;
        }
      } else {
        const doShell = this.shellWake;
        this.inboxWake = false; this.shellWake = false; this.pendingWorkWake = false;
        await this.incrementalRound(doShell);
        this.lastThreadRunAt = Date.now();
      }
    } catch (e) { this.log('poll.deferred', { kind: errorCode(e) }); }
    finally { this.running = false; }
  }
  private actionRootId(click: CardClick): string | undefined {
    const action = this.store.getAction(click.token);
    if (!action) return undefined;
    const binding = action.thread_id ? this.store.binding(action.thread_id) : undefined;
    if (binding?.root_id) return binding.root_id;
    try { return (JSON.parse(action.payload) as { new?: { rootId?: string } }).new?.rootId || undefined; }
    catch { return undefined; }
  }
  private async processInboxRow(row: Inbox, getThreads: () => Promise<ThreadInfo[]>): Promise<void> {
    const event = JSON.parse(row.payload) as Incoming | CardClick;
    if (!this.authorized(event)) { this.store.state(row.id, 'ignored'); return; }
    try {
      if (row.kind === 'message') await handleMessage(this.ctx, row, getThreads); else await handleClick(this.ctx, row);
      const resolved = this.store.db.prepare('SELECT state FROM inbox WHERE id=?').get(row.id)?.state;
      if (resolved === 'done' && this.store.hasOutbox(`error:${row.id}`)) {
        if (row.kind === 'message') {
          const m = event as Incoming;
          const rootId = m.rootId || (!m.isPrivate && this.topicGroups.get(m.chatId) ? m.id : undefined);
          this.store.stage(`error:${row.id}`, { chatId: m.chatId, rootId }, card('输入已确认', '已恢复连接并确认处理，请继续在此会话中查看回复。'));
        } else {
          const click = event as CardClick;
          this.store.stage(`error:${row.id}`, { chatId: click.chatId, rootId: this.actionRootId(click) }, card('操作已确认', '已恢复连接并确认处理这次卡片操作。'));
        }
      }
    }
    catch (e) {
      this.log('input.deferred', { kind: errorCode(e) });
      const currentState = this.store.db.prepare('SELECT state FROM inbox WHERE id=?').get(row.id)?.state;
      const failed = currentState === 'failed';
      if (currentState === 'pending' || currentState === 'unknown') {
        this.store.deferInbox(row.id);
      }
      if (row.kind === 'message') {
        const m = event as Incoming;
        const rootId = m.rootId || (!m.isPrivate && this.topicGroups.get(m.chatId) ? m.id : undefined);
        this.store.stage(`error:${row.id}`, { chatId: m.chatId, rootId }, failed ? card('输入未被接受', 'T3 或飞书拒绝了这次操作，桥已停止自动重试。请在 T3 核对会话和配置后再提交。') : card('输入尚未确认', '这条输入暂未完成。桥会核对持久收据；请勿重复发送同一任务。可在 T3 查看当前状态。'));
      } else {
        const click = event as CardClick;
        this.store.stage(`error:${row.id}`, { chatId: click.chatId, rootId: this.actionRootId(click) }, failed
          ? card('操作未被接受', 'T3 或飞书拒绝了这次卡片操作，桥已停止自动重试。请在 T3 核对状态后再试。')
          : card('操作尚未确认', '这次卡片提交暂未完成，桥会自动核对并重试，请稍候。'));
      }
    }
  }
  private async fullRound(skipSettled = false): Promise<void> {
    const threads = await this.t3.threads();
    if (this.config.discovery.enabled && this.config.feishu.ownerId) { try { await discover(this.ctx, threads); } catch (e) { this.log('discovery.deferred', { kind: errorCode(e) }); } }
    const getThreads = async () => threads;
    for (const row of this.store.pending()) await this.processInboxRow(row, getThreads);
    await discoverDesktopSides(this.ctx, threads);
    // 已归档会话不会再变化：连同以其为父会话的子任务与侧聊绑定一起跳过；
    // 定时兜底对账同时跳过已 settled 且当前非活跃的旧会话，若重新活跃仍由 onChange(threadId) 唤醒。
    const archivedIds = new Set(threads.filter(value => value.archived).map(value => value.id));
    const settledIds = skipSettled ? new Set(threads.filter(value => value.settled).map(value => value.id)) : undefined;
    const now = Date.now();
    const bindings = this.store.bindings().filter(binding => {
      const parentId = parentBindingId(this.store, binding);
      if (archivedIds.has(binding.thread_id) || (parentId && archivedIds.has(parentId))) return false;
      if (settledIds && !this.activeBindings.has(binding.thread_id) &&
        (settledIds.has(binding.thread_id) || (binding.subagent_parent_id && settledIds.has(binding.subagent_parent_id)))) return false;
      const backoff = this.missingThreadBackoff.get(binding.thread_id);
      if (backoff && now < backoff.until) return false;
      return true;
    });
    await this.syncBindings(bindings);
    await this.flush();
    this.store.setMeta('lastSuccessfulPoll', new Date().toISOString());
  }
  private async incrementalRound(doShell = false): Promise<void> {
    const dirty = new Set(this.dirtyThreads); this.dirtyThreads.clear();
    const pending = this.store.pending();
    let threads: ThreadInfo[] | undefined;
    const getThreads = async () => (threads ??= await this.t3.threads());
    if (doShell) {
      threads = await this.t3.threads();
      this.lastShellSyncAt = Date.now();
      if (this.config.discovery.enabled && this.config.feishu.ownerId) {
        try { await discover(this.ctx, threads); } catch (e) { this.log('discovery.deferred', { kind: errorCode(e) }); }
      }
      await discoverDesktopSides(this.ctx, threads);
    }
    for (const row of pending) {
      await this.processInboxRow(row, getThreads);
      const handled = this.store.db.prepare('SELECT thread_id FROM inbox WHERE id=?').get(row.id) as { thread_id: string | null } | undefined;
      if (handled?.thread_id) dirty.add(handled.thread_id);
    }
    for (const threadId of dirty) {
      const binding = this.store.binding(threadId);
      if (!binding) { this.activeBindings.delete(threadId); continue; }
      try { await this.sync(binding); } catch (e) { this.handleSyncError(binding.thread_id, e); }
    }
    await this.flush();
    this.store.setMeta('lastSuccessfulPoll', new Date().toISOString());
  }
  // 有界并发的全量对账：并发度 6 的简单 worker pool 替代完全串行扫描。
  private async syncBindings(bindings: Binding[]): Promise<void> {
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < bindings.length) {
        const binding = bindings[cursor++]!;
        try { await this.sync(binding); } catch (e) { this.handleSyncError(binding.thread_id, e); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, bindings.length) }, () => worker()));
  }
  private handleSyncError(threadId: string, error: unknown): void {
    const detail = String((error as Error)?.message ?? '').slice(0, 160);
    if (/\bHTTP 404\b/.test(detail)) {
      const prior = this.missingThreadBackoff.get(threadId);
      const failures = (prior?.failures ?? 0) + 1;
      const delayMs = Math.min(3_600_000, 300_000 * (1 << Math.min(failures - 1, 4)));
      this.missingThreadBackoff.set(threadId, { until: Date.now() + delayMs, failures });
      this.activeBindings.delete(threadId);
    }
    this.log('sync.deferred', { kind: errorCode(error), thread: threadId, detail });
  }
  private async isTopicGroup(chatId: string): Promise<boolean> {
    if (!this.topicGroups.has(chatId)) {
      try { this.topicGroups.set(chatId, await this.feishu.isTopicGroup(chatId)); }
      catch (e) { this.log('topic-group.deferred', errorFields(e)); return false; }
    }
    return this.topicGroups.get(chatId)!;
  }
  private async sync(binding: Binding): Promise<ThreadSnapshot> {
    const snapshot = await this.t3.snapshot(binding.thread_id);
    this.missingThreadBackoff.delete(binding.thread_id);
    if (!allowedBinding(this.config, this.store, binding, snapshot.thread)) { this.activeBindings.delete(binding.thread_id); return snapshot; }
    for (const entry of snapshot.completedTurnUsages ?? []) {
      this.store.recordTurnUsage(binding.thread_id, entry.turnId, entry.usage);
    }
    const target = { chatId: binding.chat_id, rootId: binding.root_id || undefined };
    this.queue.sync(binding, snapshot);
    const missingQueueRuns = this.queue.missingRunIds(binding, snapshot);
    if (missingQueueRuns.length) {
      try {
        const removed = await this.t3.removedQueueRuns(binding.thread_id, missingQueueRuns);
        if (removed.length) this.queue.sync(binding, { ...snapshot, queueRuns: [...(snapshot.queueRuns ?? []), ...removed] });
      } catch (e) { this.log('queue.reconciliation.deferred', { kind: errorCode(e) }); }
    }
    const cotKeys = new Map<string, string>();
    const commentary = new Set<string>();
    const existingMirror = this.store.db.prepare('SELECT created_at FROM outbox WHERE key=?');
    const bodyLayoutSince = this.store.meta('bodyLayoutSince')!;
    const handoffs = new Map<string, string>();
    for (const message of snapshot.messages) {
      if (message.sideChatHandoff && message.runId && message.createdAt >= binding.cutoff && !handoffs.has(message.runId)) {
        handoffs.set(message.runId, message.id);
      }
    }
    // The newest completed steer input opens the next CoT segment right under
    // its Feishu message; entries missing from the bounded snapshot fall back
    // to promotion order.
    const latestSteer = new Map<string, { id: string; createdAt?: string }>();
    for (const steer of snapshot.promotedSteers ?? []) {
      if (steer.status !== 'completed') continue;
      const candidate = { id: steer.userMessageId, createdAt: snapshot.messages.find(message => message.id === steer.userMessageId)?.createdAt };
      const prior = latestSteer.get(steer.runId);
      if (!prior ||
          (candidate.createdAt !== undefined && (prior.createdAt === undefined || candidate.createdAt >= prior.createdAt)) ||
          (candidate.createdAt === undefined && prior.createdAt === undefined)) {
        latestSteer.set(steer.runId, candidate);
      }
    }
    const placementsById = new Map(snapshot.messages.map(message => [message.id, message.replyPlacement]));
    for (const run of snapshot.cotRuns ?? []) {
      if (run.createdAt < binding.cutoff) continue;
      const items = run.items.filter(item => !item.messageId || !existingMirror.get(`message:${binding.thread_id}:${item.messageId}:0`));
      const staged = this.cot.stage({ ...run, items, handoffMessageId: handoffs.get(run.runId), steerMessageId: latestSteer.get(run.runId)?.id }, target);
      if (staged) {
        cotKeys.set(run.runId, staged.key);
        const stagedIds = new Set(staged.messageIds);
        for (const item of items) {
          if (!item.messageId || !stagedIds.has(item.messageId)) continue;
          // A pending message mirrored into CoT keeps its mirror slot free:
          // once the timeline promotes it to an answer it must still post as
          // a regular reply instead of staying trapped in the progress stream.
          const placement = placementsById.get(item.messageId);
          if (placement !== 'answer' && placement !== 'pending') commentary.add(item.messageId);
        }
      }
    }
    const pastProgress = new Map<string, Set<string>>();
    for (const message of snapshot.messages) {
      if (message.role !== 'assistant' || message.createdAt < binding.cutoff) continue;
      if (message.replyPlacement === 'progress') {
        commentary.add(message.id);
      } else if (message.replyPlacement !== 'answer' && message.replyPlacement !== 'pending' && message.runId && !commentary.has(message.id)) {
        // A steering boundary can infer an answer from prior progress. Keep
        // the recorded CoT placement unless T3 confirms an actual answer.
        let ids = pastProgress.get(message.runId);
        if (!ids) {
          ids = this.cot.progressMessageIds(binding.thread_id, message.runId);
          pastProgress.set(message.runId, ids);
        }
        if (ids.has(message.id)) commentary.add(message.id);
      }
    }
    const managedGroupOwner = this.store.managedGroupThread(binding.chat_id);
    const ownsManagedGroup = !binding.root_id && managedGroupOwner === binding.thread_id;
    // 托管群内的主聊与侧聊在桌面端提问回复完成时统一 @owner；子 Agent 话题仍仅在飞书主动发言时提醒。
    const managedGroup = Boolean(managedGroupOwner) && !binding.subagent_parent_id;
    const groupName = managedGroupName(snapshot.thread);
    if (ownsManagedGroup && groupName !== binding.title) {
      try { await this.feishu.renameGroup(binding.chat_id, groupName); this.store.title(binding.thread_id, groupName); } catch (e) { this.log('rename.deferred', errorFields(e)); }
    }
    for (const thought of snapshot.reasoning ?? []) {
      if (thought.createdAt < binding.cutoff) continue;
      if (thought.runId && (cotKeys.has(thought.runId) || this.cot.hasRun(binding.thread_id, thought.runId))) continue;
      const key = `reasoning:${binding.thread_id}:${thought.id}`;
      // History can still contain reasoning after its run leaves the bounded
      // projection. Only a current turn can start a standalone fallback.
      const current = Boolean(thought.runId && thought.runId === snapshot.activeRunId);
      if (!current && !existingMirror.get(`${key}:0`)) continue;
      const parts = splitText(thought.text);
      for (const [index, text] of parts.entries()) {
        const pageKey = `${key}:${index}`;
        if (current || existingMirror.get(pageKey)) this.store.stage(pageKey, target, card('思考过程', text, [], undefined, { complete: thought.complete }));
      }
    }
    const replyRuns = new Map(snapshot.queueRuns?.map(run => [run.id, run]));
    const steered = steeredReplies(snapshot, replyRuns, commentary, binding.cutoff);
    const rootInputId = target.rootId ? topicRoute(this.store, desktopSideKey(binding.thread_id))?.rootInputId : undefined;
    for (const message of snapshot.messages) {
      if (message.createdAt < binding.cutoff || this.store.isOrigin(message.id)) continue;
      const key = `message:${binding.thread_id}:${message.id}`;
      const old = existingMirror.get(`${key}:0`)?.created_at;
      const willStageBody = message.id !== rootInputId && !commentary.has(message.id) && !(message.replyPlacement === 'pending' && !old);
      const legacyLayout = typeof old === 'string' && old < bodyLayoutSince;
      const embedInCard = willStageBody && !legacyLayout;
      const { topImages, cardImages, cardFiles, failedVisuals, deferredOutbox } = await syncMessageMedia(this.ctx, binding, target, message, embedInCard);
      if (willStageBody) {
        const input = message.role === 'user';
        const run = message.runId ? replyRuns.get(message.runId) : undefined;
        const inputLabel = message.sideChatHandoff ? '侧聊回传' : message.inputSource === 'webhook' ? 'Webhook 触发' : message.inputSource === 'scheduled' ? '定时任务' : '用户消息';
        const footer = input ? { source: inputLabel, mention: undefined } : replyFooter(this.ctx, binding, message, run, managedGroup, run && steered.get(run.id));
        if (footer.mention) footer.mention = pendingReplyMention(this.store, `${key}:0`, footer.mention, run?.completedAt);
        const label = input ? '用户消息' : message.complete ? 'T3 回复' : 'T3 正在回复';
        const cotKey = !input && message.runId ? cotKeys.get(message.runId) : undefined;
        if (legacyLayout) {
          // Existing outbox indices keep their original 6,000-character boundaries.
          const parts = splitText(message.text);
          for (let i = 0; i < parts.length; i++) this.store.stage(`${key}:${i}`, target,
            card(label, parts[i]!, [], undefined, { ...footer, mention: i === 0 ? footer.mention : undefined }), cotKey);
        } else {
          // 已完成且已投递过的正文，内容、附件和 footer 未变时跳过重复的分页、
          // Markdown AST 解析与字节测量；有变化则重算并刷新签名缓存。
          const bodyAttachments = topImages.length || cardImages.length || cardFiles.length || failedVisuals.length
            ? { topImages, images: cardImages, files: cardFiles, failedVisuals, filesInThread: !target.rootId } : undefined;
          const stable = Boolean(input || message.complete) && Boolean(existingMirror.get(`${key}:0`));
          const sig = stable ? stableId('body-stage', JSON.stringify([message.text, label, footer, cotKey ?? '', bodyAttachments ?? null])) : undefined;
          if (sig === undefined || this.bodyStageCache.get(key) !== sig) {
            await this.stageBody(key, target, message.text, Boolean(input || message.complete), label, footer, cotKey, bodyAttachments);
            if (sig !== undefined) this.rememberBodyStage(key, sig);
          }
        }
      }
      for (const item of deferredOutbox) {
        const afterKey = willStageBody ? `${key}:0` : undefined;
        this.store.stage(item.key, target, item.record, undefined, afterKey, item.replyInCardThread);
      }
    }
    const priorRun = this.store.meta(`activeRun:${binding.thread_id}`);
    if (priorRun && priorRun !== snapshot.activeRunId && this.store.hasOutbox(`progress:${binding.thread_id}:${priorRun}`)) this.store.stage(`progress:${binding.thread_id}:${priorRun}`, target, card('执行进度', this.store.meta(`progressBody:${binding.thread_id}:${priorRun}`) || '本轮已结束。', [], undefined, { complete: true }));
    if (snapshot.activeRunId && snapshot.progress.length && !cotKeys.has(snapshot.activeRunId)) {
      const progress = snapshot.progress.slice(-12).join('\n').slice(-6000);
      this.store.setMeta(`progressBody:${binding.thread_id}:${snapshot.activeRunId}`, progress);
      this.store.stage(`progress:${binding.thread_id}:${snapshot.activeRunId}`, target, card('执行进度', progress, [], undefined, { complete: false }));
    }
    this.store.setMeta(`activeRun:${binding.thread_id}`, snapshot.activeRunId ?? '');
    const pendingIds = snapshot.requests.map(r => r.id);
    const old = JSON.parse(this.store.meta(`requests:${binding.thread_id}`) ?? '[]') as string[];
    for (const request of snapshot.requests) {
      const buttons = request.kind === 'approval' ? request.decisions.map(decision => ({ label: decisionLabel(decision), token: this.store.action(binding.thread_id, binding.chat_id, request.id, { decision }) })) :
        [{ label: '提交回答', token: this.store.action(binding.thread_id, binding.chat_id, request.id, { question: true }) }];
      this.store.stage(`request:${binding.thread_id}:${request.id}`, target, card(request.kind === 'approval' ? '需要审批' : '需要回答', request.title, buttons, request.kind === 'question' ? request.questions : undefined, { details: `请求 ID：\`${request.id}\`` }));
    }
    const answeredIds = new Set<string>();
    for (const request of snapshot.answeredRequests ?? []) {
      if (pendingIds.includes(request.id)) continue;
      const key = `request:${binding.thread_id}:${request.id}`;
      // Only update cards this bridge already created; never broadcast old questions.
      if (!this.store.hasOutbox(key)) continue;
      this.store.stage(key, target, answeredCard(request)); answeredIds.add(request.id);
    }
    for (const request of snapshot.resolvedApprovals ?? []) {
      if (pendingIds.includes(request.id)) continue;
      const key = `request:${binding.thread_id}:${request.id}`;
      if (!this.store.hasOutbox(key)) continue;
      this.store.stage(key, target, card('审批已处理', `${request.title}\n\n你的选择：${decisionLabel(request.decision)}`)); answeredIds.add(request.id);
    }
    for (const id of old.filter(id => !pendingIds.includes(id) && !answeredIds.has(id))) this.store.stage(`request:${binding.thread_id}:${id}`, target, card('请求已结束', '该请求已由飞书或 T3 处理，旧按钮已失效。'));
    this.store.setMeta(`requests:${binding.thread_id}`, JSON.stringify(pendingIds));
    this.rememberSnapshot(binding.thread_id, snapshot);
    await enrichSubagents(this.ctx, binding, snapshot);
    syncSubagents(this.ctx, binding, snapshot);
    this.trackActivity(binding.thread_id, snapshot);
    return snapshot;
  }
  private rememberSnapshot(threadId: string, snapshot: ThreadSnapshot): void {
    this.lastSnapshots.delete(threadId);
    this.lastSnapshots.set(threadId, snapshot);
    if (this.lastSnapshots.size > 64) {
      const oldest = this.lastSnapshots.keys().next().value;
      if (oldest !== undefined) this.lastSnapshots.delete(oldest);
    }
  }
  // 轻量轮询只复查活跃会话：执行中的轮次、待处理请求、未完成的流式或
  // 待分类消息、排队任务和未结束的子任务都算活跃，其余会话退出热路径。
  private trackActivity(threadId: string, snapshot: ThreadSnapshot): void {
    const live = Boolean(snapshot.activeRunId || snapshot.requests.length ||
      snapshot.messages.some(m => !m.complete || m.replyPlacement === 'pending') ||
      snapshot.queueRuns?.some(r => r.status === 'queued') ||
      snapshot.subagents?.some(a => a.status === 'pending' || a.status === 'running' || a.status === 'waiting'));
    if (live) this.activeBindings.add(threadId); else this.activeBindings.delete(threadId);
  }
  private rememberBodyStage(key: string, sig: string): void {
    if (this.bodyStageCache.size > 4000) {
      let evicted = 0;
      for (const cached of this.bodyStageCache.keys()) {
        this.bodyStageCache.delete(cached);
        if (++evicted >= 1000) break;
      }
    }
    this.bodyStageCache.set(key, sig);
  }
  private async stageBody(
    key: string, target: Target, text: string, complete: boolean, label: string,
    footer: Partial<ReplyFooter>, cotKey?: string,
    attachments?: { topImages: CardImage[]; images: CardImage[]; files: string[]; failedVisuals?: string[]; filesInThread: boolean },
  ): Promise<void> {
    const build = (elements: Json[], first: boolean, last: boolean, pageInfo?: { index: number; total: number }) => card(label, '', [], undefined, {
      ...(last ? footer : { source: footer.source, pageNote: pageInfo ? `第 ${pageInfo.index + 1} / ${pageInfo.total} 页 · 续见下条` : undefined }),
      mention: first ? footer.mention : undefined, bodyElements: elements,
      ...(first && attachments?.topImages.length ? { topImages: attachments.topImages } : {}),
      ...(last && attachments?.images.length ? { images: attachments.images } : {}),
      ...(last && attachments?.files.length ? { files: attachments.files, filesInThread: attachments.filesInThread } : {}),
      ...(last && attachments?.failedVisuals?.length ? { failedVisuals: attachments.failedVisuals } : {}),
    });
    const measure = (elements: Json[], first: boolean) => Buffer.byteLength(JSON.stringify(
      feishuSendBody(target, build(elements, first, true), '00000000-0000-4000-8000-000000000000'),
    ));
    const { pages, overflow } = paginateBody(text, measure, complete);
    const file = overflow && complete ? await fullBodyFile(this.ctx, key, text) : undefined;
    if (overflow) {
      const note = file ? '正文预览 · 完整内容请见随后发送的 Markdown 附件。' :
        complete ? '正文预览 · 完整内容请在 T3 查看。' : '正文预览 · 将在本轮结束后同步完整内容。';
      pages[0]!.push(markdown(note, 'notation'));
    }
    const multiPage = pages.length > 1;
    for (const [index, elements] of pages.entries()) {
      const pageInfo = multiPage ? { index, total: pages.length } : undefined;
      this.store.stage(`${key}:${index}`, target, build(elements, index === 0, index === pages.length - 1, pageInfo), cotKey,
        index > 0 ? `${key}:${index - 1}` : undefined);
    }
    if (file) this.store.stage(`${key}:full-markdown`, target, file, cotKey, `${key}:0`);
  }
  async flush(): Promise<void> {
    const delivered = await this.flushCards();
    this.recheckDeliveredReactions(delivered);
    await this.queue.flushReactions();
    await this.cot.flush();
    const moreDelivered = await this.flushCards();
    if (moreDelivered.size) {
      this.recheckDeliveredReactions(moreDelivered);
      await this.queue.flushReactions();
    }
  }
  private recheckDeliveredReactions(threadIds: Set<string>): void {
    for (const threadId of threadIds) {
      const snapshot = this.lastSnapshots.get(threadId);
      const binding = snapshot ? this.store.binding(threadId) : undefined;
      if (binding && snapshot) this.queue.sync(binding, snapshot);
    }
  }
  private async flushCards(): Promise<Set<string>> {
    const deliveredThreads = new Set<string>();
    for (let pass = 0; pass < 4; pass++) {
      const rows = this.store.deliveries();
      if (!rows.length) break;
      let progressed = false;
      for (const pending of rows) {
        const row = applyReplyNotification(this.ctx, pending);
        if (row.hash === row.sent_hash) { this.store.delivered(row.key, row.message_id!, row.hash); progressed = true; continue; }
        const wirePayload = row.message_id ? row.payload : (row.attempt_payload ?? row.payload), wireHash = row.message_id ? row.hash : (row.attempt_hash ?? row.hash);
        this.store.delivering(row.key, wirePayload, wireHash);
        try {
          let id = row.message_id; const payload = JSON.parse(wirePayload);
          if (id) await this.feishu.update(id, payload);
          else {
            const rootId = row.root_id || (row.reply_to_after && row.after_key ? this.store.deliveredId(row.after_key) : undefined) || undefined;
            id = await this.feishu.send({ chatId: row.chat_id, rootId }, payload, row.nonce);
          }
          this.store.delivered(row.key, id, wireHash);
          progressed = true;
          if (row.key.startsWith('message:') && row.key.endsWith(':0')) {
            const threadId = this.store.target(row.chat_id, row.root_id || undefined)?.thread_id;
            if (threadId) deliveredThreads.add(threadId);
          }
          if (managedTopicKey(row.key)) activateTopic(this.store, row.key, row.chat_id, id, this.onTopicActivated);
        } catch (e) {
          // A limit on a retry cannot resolve an earlier unknown send.
          if (e instanceof FeishuRateLimitError && row.state !== 'unknown') this.store.rateLimited(row);
          else this.store.uncertain(row.key);
          this.log('delivery.deferred', errorFields(e));
        }
      }
      if (!progressed) break;
    }
    return deliveredThreads;
  }
}
