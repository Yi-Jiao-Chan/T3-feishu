import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  defaultNotificationPolicy,
  mergeNotificationHistory,
  notificationScopeChain,
  type NotificationPolicy,
  type NotificationPolicySource,
  type NotificationRevision,
  type ScopedNotificationEntry,
} from './notifications.js';
import type { Incoming, CardClick, PlatformMessage, Target, Submission, TokenUsage } from './types.js';

export const stableId = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
export interface Binding { thread_id: string; chat_id: string; root_id: string; title: string; cutoff: string; subagent_parent_id: string | null }
export interface Inbox { id: string; kind: 'message' | 'action'; payload: string; state: string; submission: string | null; thread_id: string | null; created_at: string; retry_at?: number; attempts?: number }
export interface Delivery { key: string; chat_id: string; root_id: string; payload: string; hash: string; sent_hash: string | null; message_id: string | null; state: string; nonce: string; created_at: string; attempt_payload: string|null; attempt_hash: string|null; after_key?: string|null; reply_to_after?: number }
export interface Action { token: string; thread_id: string; chat_id: string; request_id: string; payload: string; expires_at: string; message_id: string | null }

export class Store {
  readonly db: DatabaseSync;
  private inTransaction = false;
  private lastCheckpointAt = 0;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(directory, 0o700);
    const filename = join(directory, 'bridge.sqlite');
    this.db = new DatabaseSync(filename); chmodSync(filename, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bindings(thread_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,root_id TEXT NOT NULL DEFAULT '',title TEXT NOT NULL,cutoff TEXT NOT NULL,UNIQUE(chat_id,root_id));
      CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',submission TEXT,thread_id TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(key TEXT PRIMARY KEY,chat_id TEXT NOT NULL,root_id TEXT NOT NULL,payload TEXT NOT NULL,hash TEXT NOT NULL,sent_hash TEXT,message_id TEXT,state TEXT NOT NULL DEFAULT 'pending',nonce TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions(token TEXT PRIMARY KEY,thread_id TEXT NOT NULL,chat_id TEXT NOT NULL,request_id TEXT NOT NULL,payload TEXT NOT NULL,expires_at TEXT NOT NULL,message_id TEXT);
      CREATE TABLE IF NOT EXISTS groups(thread_id TEXT PRIMARY KEY,nonce TEXT NOT NULL,state TEXT NOT NULL,chat_id TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_members(chat_id TEXT NOT NULL,user_id TEXT NOT NULL,PRIMARY KEY(chat_id,user_id));
      CREATE TABLE IF NOT EXISTS notification_rules(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL,scope TEXT NOT NULL DEFAULT '',changed_at INTEGER NOT NULL,policy TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS notification_rules_user_time ON notification_rules(user_id,changed_at,id);
      CREATE TABLE IF NOT EXISTS attachments(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS origins(message_id TEXT PRIMARY KEY,inbox_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cot_streams(key TEXT PRIMARY KEY,thread_id TEXT NOT NULL,run_id TEXT NOT NULL,chat_id TEXT NOT NULL,root_id TEXT NOT NULL,origin_id TEXT NOT NULL DEFAULT '',document TEXT NOT NULL,confirmed TEXT,state TEXT NOT NULL DEFAULT 'ready',phase TEXT,pending TEXT,message_id TEXT,cot_id TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cot_items(stream_key TEXT NOT NULL,item_id TEXT NOT NULL,position INTEGER NOT NULL,payload TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(stream_key,item_id));
      CREATE INDEX IF NOT EXISTS cot_items_stream_pos ON cot_items(stream_key, position);
      CREATE TABLE IF NOT EXISTS thread_turn_usage(thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,input_tokens INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,cached_input_tokens INTEGER NOT NULL DEFAULT 0,cache_creation_tokens INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(thread_id,turn_id));
      CREATE TABLE IF NOT EXISTS thread_context_messages(thread_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(thread_id,message_id));
      CREATE INDEX IF NOT EXISTS outbox_chat_key_idx ON outbox(chat_id, key);
      CREATE INDEX IF NOT EXISTS inbox_pending_idx ON inbox(state, created_at) WHERE state IN ('pending','unknown');
      CREATE INDEX IF NOT EXISTS actions_thread_req_idx ON actions(thread_id, request_id);
      CREATE INDEX IF NOT EXISTS actions_expires_idx ON actions(expires_at);
    `);
    if(!this.db.prepare('PRAGMA table_info(bindings)').all().some(row=>row.name==='subagent_parent_id')){
      this.db.exec('ALTER TABLE bindings ADD COLUMN subagent_parent_id TEXT');
    }
    const outboxColumns=this.db.prepare('PRAGMA table_info(outbox)').all().map(row=>row.name);
    for(const column of ['attempt_payload','attempt_hash'])if(!outboxColumns.includes(column))this.db.exec(`ALTER TABLE outbox ADD COLUMN ${column} TEXT`);
    for(const column of ['first_attempt_at','retry_at','attempts'])if(!outboxColumns.includes(column))this.db.exec(`ALTER TABLE outbox ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    if(!outboxColumns.includes('cot_key'))this.db.exec('ALTER TABLE outbox ADD COLUMN cot_key TEXT');
    if(!outboxColumns.includes('after_key'))this.db.exec('ALTER TABLE outbox ADD COLUMN after_key TEXT');
    if(!outboxColumns.includes('reply_to_after'))this.db.exec('ALTER TABLE outbox ADD COLUMN reply_to_after INTEGER NOT NULL DEFAULT 0');
    const inboxColumns=this.db.prepare('PRAGMA table_info(inbox)').all().map(row=>row.name);
    for(const column of ['retry_at','attempts'])if(!inboxColumns.includes(column))this.db.exec(`ALTER TABLE inbox ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    if(!inboxColumns.includes('updated_at'))this.db.exec('ALTER TABLE inbox ADD COLUMN updated_at TEXT');
    const cotColumns=this.db.prepare('PRAGMA table_info(cot_streams)').all().map(row=>row.name);
    for(const column of ['retry_at','attempts'])if(!cotColumns.includes(column))this.db.exec(`ALTER TABLE cot_streams ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    const notifColumns=this.db.prepare('PRAGMA table_info(notification_rules)').all().map(row=>row.name);
    if(!notifColumns.includes('scope'))this.db.exec("ALTER TABLE notification_rules ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS notification_rules_user_scope_time ON notification_rules(user_id,scope,changed_at,id)');
    this.db.exec("CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox(state, retry_at) WHERE state IN ('pending','unknown')");
    this.db.exec("CREATE INDEX IF NOT EXISTS cot_streams_ready_idx ON cot_streams(state, created_at) WHERE state='ready'");
    this.db.exec('CREATE INDEX IF NOT EXISTS origins_inbox_idx ON origins(inbox_id)');
    // In-flight effects survive process death as uncertain, never as unsent.
    this.db.exec("UPDATE inbox SET state='unknown' WHERE state='dispatching'; UPDATE outbox SET state='unknown' WHERE state='sending'; UPDATE groups SET state='unknown' WHERE state='creating'; UPDATE cot_streams SET state='unknown' WHERE state='dispatching'");
    if (!this.meta('discoverySince')) this.setMeta('discoverySince', new Date().toISOString());
    if (!this.meta('nativeCotSince')) this.setMeta('nativeCotSince', new Date().toISOString());
    if (!this.meta('replyMentionsSince')) this.setMeta('replyMentionsSince', new Date().toISOString());
    if (!this.meta('replySteerMentionsSince')) this.setMeta('replySteerMentionsSince', new Date().toISOString());
    if (!this.meta('bodyLayoutSince')) this.setMeta('bodyLayoutSince', new Date().toISOString());
    if (!this.meta('subagentTopicsSince')) this.setMeta('subagentTopicsSince', new Date().toISOString());
    if (!this.meta('desktopSideTopicsSince')) {
      // Catch side chats opened just before an upgrade without replaying old conversations.
      this.setMeta('desktopSideTopicsSince', new Date(Date.now()-15*60000).toISOString());
    }
    if (!this.meta('directReactionsSince')) {
      this.setMeta('directReactionsSince', new Date(Date.now()-15*60000).toISOString());
    }
  }
  close(): void { this.db.close(); }
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }
  meta(key: string): string | undefined { return (this.db.prepare('SELECT value FROM meta WHERE key=?').get(key) as {value: string} | undefined)?.value; }
  setMeta(key: string, value: string): void { this.db.prepare('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value); }
  bindings(): Binding[] { return this.db.prepare('SELECT * FROM bindings').all() as unknown as Binding[]; }
  binding(threadId: string): Binding | undefined { return this.db.prepare('SELECT * FROM bindings WHERE thread_id=?').get(threadId) as unknown as Binding | undefined; }
  target(chatId: string, rootId = ''): Binding | undefined { return this.db.prepare('SELECT * FROM bindings WHERE chat_id=? AND root_id=?').get(chatId, rootId) as unknown as Binding | undefined; }
  hasChatBinding(chatId: string): boolean { return !!this.db.prepare('SELECT 1 FROM bindings WHERE chat_id=? LIMIT 1').get(chatId); }
  bind(threadId: string, target: Target, title: string, cutoff: string, subagentParentId?: string): void {
    this.db.prepare('INSERT INTO bindings(thread_id,chat_id,root_id,title,cutoff,subagent_parent_id) VALUES(?,?,?,?,?,?)')
      .run(threadId, target.chatId, target.rootId ?? '', title, cutoff, subagentParentId??null);
  }
  managedTopic(chatId: string, rootId: string): Pick<Delivery, 'key'|'message_id'|'state'>|undefined {
    // An accepted send with a lost receipt can expose its topic before we know
    // its message ID. Hold unknown roots until the idempotent send reconciles.
    // 仅匹配顶级群消息（root_id=''）：话题内部发送的看板卡无法开启二级话题，
    // 不能因回执未确认而误拦截群主流里的普通回复。
    return this.db.prepare(`SELECT key,message_id,state FROM outbox
      WHERE chat_id=? AND root_id='' AND (key LIKE 'subagent:%' OR key LIKE 'subagent-board:%' OR key LIKE 'desktop-side:%') AND
        (message_id=? OR (message_id IS NULL AND first_attempt_at>0))
      ORDER BY message_id IS NULL,state='needs-review' LIMIT 1`).get(chatId,rootId) as unknown as Pick<Delivery, 'key'|'message_id'|'state'>|undefined;
  }
  title(threadId: string, title: string): void { this.db.prepare('UPDATE bindings SET title=? WHERE thread_id=?').run(title, threadId); }
  accept(kind: 'message' | 'action', id: string, payload: Incoming | CardClick): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO inbox(id,kind,payload,created_at) VALUES(?,?,?,?)').run(id, kind, JSON.stringify(payload), new Date().toISOString()).changes === 1;
  }
  pending(now = Date.now()): Inbox[] { return this.db.prepare("SELECT * FROM inbox WHERE state IN ('pending','unknown') AND retry_at<=? ORDER BY created_at LIMIT 100").all(now) as unknown as Inbox[]; }
  state(id: string, state: string): void { this.db.prepare('UPDATE inbox SET state=?,updated_at=? WHERE id=?').run(state, new Date().toISOString(), id); }
  deferInbox(id: string, delayMs?: number): void {
    const now = Date.now();
    if (delayMs !== undefined) {
      this.db.prepare('UPDATE inbox SET retry_at=? WHERE id=?').run(now + delayMs, id);
    } else {
      this.db.prepare('UPDATE inbox SET attempts=attempts+1,retry_at=?+MIN(60000,3000*(1 << MIN(attempts,5))) WHERE id=?').run(now, id);
    }
  }
  prepare(id: string, threadId: string, submission: Submission): void {
    this.transaction(() => {
      this.db.prepare('UPDATE inbox SET submission=?,thread_id=? WHERE id=?').run(JSON.stringify(submission), threadId, id);
      this.db.prepare('INSERT OR IGNORE INTO origins VALUES(?,?)').run(submission.messageId, id);
    });
  }
  isOrigin(messageId: string): boolean { return !!this.db.prepare('SELECT 1 FROM origins WHERE message_id=?').get(messageId); }
  allowGroupMember(chatId: string, userId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO group_members(chat_id,user_id) VALUES(?,?)').run(chatId,userId);
  }
  isAllowedGroupMember(chatId: string, userId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM group_members WHERE chat_id=? AND user_id=?').get(chatId,userId);
  }
  groupOpenPolicy(): { enabled: boolean; maxMembers: number } {
    const raw = this.meta('groupOpenPolicy');
    if (!raw) return { enabled: false, maxMembers: 8 };
    try {
      const parsed = JSON.parse(raw) as { enabled?: unknown; maxMembers?: unknown };
      const maxMembers = typeof parsed.maxMembers === 'number' && Number.isSafeInteger(parsed.maxMembers) && parsed.maxMembers >= 1
        ? parsed.maxMembers : 8;
      return { enabled: parsed.enabled === true, maxMembers };
    } catch {
      return { enabled: false, maxMembers: 8 };
    }
  }
  setGroupOpenPolicy(policy: { enabled: boolean; maxMembers: number }): void {
    const maxMembers = Number.isSafeInteger(policy.maxMembers) && policy.maxMembers >= 1 ? policy.maxMembers : 8;
    this.setMeta('groupOpenPolicy', JSON.stringify({ enabled: Boolean(policy.enabled), maxMembers }));
  }
  groupMemberCount(chatId: string): number | undefined {
    const raw = this.meta(`groupMemberCount:${chatId}`);
    if (!raw || !/^\d+$/.test(raw)) return undefined;
    const count = Number(raw);
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }
  setGroupMemberCount(chatId: string, count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) return;
    this.setMeta(`groupMemberCount:${chatId}`, String(count));
  }
  recordContextMessage(threadId: string, messageId: string): void {
    if (!threadId || !messageId) return;
    this.db.prepare('INSERT OR IGNORE INTO thread_context_messages(thread_id,message_id) VALUES(?,?)').run(threadId, messageId);
  }
  hasContextMessage(threadId: string, messageId: string): boolean {
    if (!threadId || !messageId) return false;
    if (this.db.prepare('SELECT 1 FROM thread_context_messages WHERE thread_id=? AND message_id=?').get(threadId, messageId)) return true;
    const prefix = `msg:${threadId}:`;
    return !!this.db.prepare('SELECT 1 FROM outbox WHERE message_id=? AND substr(key,1,?)=? LIMIT 1').get(messageId, prefix.length, prefix);
  }
  notificationHistory(
    user:string,since:number,through:number,target?:Target,defaults?:NotificationPolicy,
  ):NotificationRevision[]{
    const chain=notificationScopeChain(target);
    const readFirst=this.db.prepare('SELECT id,changed_at,policy FROM notification_rules WHERE user_id=? AND scope=? AND changed_at<=? ORDER BY changed_at DESC,id DESC LIMIT 1');
    const readLater=this.db.prepare('SELECT id,changed_at,policy FROM notification_rules WHERE user_id=? AND scope=? AND changed_at>? AND changed_at<=? ORDER BY changed_at,id');
    const layers:ScopedNotificationEntry[][]=chain.map(({key})=>{
      const first=readFirst.get(user,key,since);
      const later=readLater.all(user,key,since,through);
      return (first?[first,...later]:later).map(row=>({
        id:Number(row.id),
        changedAt:Number(row.changed_at),
        policy:JSON.parse(String(row.policy)) as NotificationPolicy|null,
      }));
    });
    return mergeNotificationHistory(layers,defaults??defaultNotificationPolicy(DEFAULT_NOTIFICATION_TIMEZONE),since);
  }
  currentNotification(
    user:string,target:Target|undefined,defaults:NotificationPolicy,
  ):{policy:NotificationPolicy;source:NotificationPolicySource;hasLocalOverride:boolean}{
    const chain=notificationScopeChain(target);
    const readLatest=this.db.prepare('SELECT policy FROM notification_rules WHERE user_id=? AND scope=? ORDER BY changed_at DESC,id DESC LIMIT 1');
    let policy:NotificationPolicy=defaults;
    let source:NotificationPolicySource='default';
    let hasLocalOverride=false;
    for(let i=0;i<chain.length;i++){
      const row=readLatest.get(user,chain[i]!.key);
      const parsed=row?(JSON.parse(String(row.policy)) as NotificationPolicy|null):null;
      if(parsed){
        policy=parsed;
        source=chain[i]!.kind;
        if(i===chain.length-1)hasLocalOverride=true;
      }
    }
    return {policy,source,hasLocalOverride};
  }
  finishNotification(
    rowId:string,target:Target,reply:PlatformMessage,user:string,now:number,policy?:NotificationPolicy|null,scope='',
  ):void{
    this.transaction(()=>{
      if(policy!==undefined){
        this.db.prepare('INSERT INTO notification_rules(user_id,scope,changed_at,policy) VALUES(?,?,?,?)')
          .run(user,scope,now,policy===null?'null':JSON.stringify(policy));
      }
      this.stage(`reply:${rowId}`,target,reply);
      this.state(rowId,'done');
    });
  }
  attachment(key: string): string | undefined { return (this.db.prepare('SELECT value FROM attachments WHERE key=?').get(key) as {value: string} | undefined)?.value; }
  cacheAttachment(key: string, value: unknown): void { this.db.prepare('INSERT INTO attachments VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
  stage(key: string, target: Target, message: PlatformMessage, cotKey?: string, afterKey?: string, replyToAfter = false): void {
    const payload = JSON.stringify(message), hash = stableId(payload);
    this.db.prepare(`INSERT INTO outbox(key,chat_id,root_id,payload,hash,nonce,created_at,cot_key,after_key,reply_to_after) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,hash=excluded.hash,
      cot_key=COALESCE(excluded.cot_key,outbox.cot_key),after_key=COALESCE(excluded.after_key,outbox.after_key),
      reply_to_after=CASE WHEN excluded.reply_to_after=1 THEN 1 ELSE outbox.reply_to_after END,
      state=CASE WHEN outbox.hash=excluded.hash OR outbox.state='sending' THEN outbox.state WHEN outbox.message_id IS NOT NULL THEN 'pending' ELSE outbox.state END`).run(key, target.chatId, target.rootId ?? '', payload, hash, randomUUID(), new Date().toISOString(),cotKey??null,afterKey??null,replyToAfter?1:0);
  }
  deliveries(): Delivery[] {
    this.db.prepare("UPDATE outbox SET state='needs-review' WHERE state='unknown' AND message_id IS NULL AND first_attempt_at>0 AND first_attempt_at<?").run(Date.now()-50*60000);
    // Keep the first CoT message ahead of the reply, then let conversation
    // cards flow while the native stream is active or rolling over.
    // 新消息（message_id IS NULL）永远优先于历史卡片的 PATCH 更新，避免样式刷新造成队头阻塞。
    return this.db.prepare("SELECT * FROM outbox WHERE state IN ('pending','unknown') AND retry_at<=? AND NOT EXISTS(SELECT 1 FROM cot_streams c WHERE c.key=outbox.cot_key AND c.state IN ('ready','active','dispatching') AND c.message_id IS NULL AND c.confirmed IS NULL) AND (after_key IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.key=outbox.after_key AND parent.state='sent')) ORDER BY message_id IS NOT NULL,retry_at,created_at LIMIT 50").all(Date.now()) as unknown as Delivery[];
  }
  delivering(key: string,payload: string,hash: string): void { this.db.prepare("UPDATE outbox SET state='sending',attempt_payload=?,attempt_hash=?,first_attempt_at=CASE WHEN first_attempt_at=0 THEN ? ELSE first_attempt_at END WHERE key=?").run(payload,hash,Date.now(),key); }
  delivered(key: string, id: string, hash: string): void {
    this.db.prepare("UPDATE outbox SET message_id=?,sent_hash=?,attempts=0,retry_at=0,state=CASE WHEN hash=? THEN 'sent' ELSE 'pending' END,attempt_payload=CASE WHEN hash=? THEN NULL ELSE attempt_payload END,attempt_hash=CASE WHEN hash=? THEN NULL ELSE attempt_hash END WHERE key=?")
      .run(id, hash, hash, hash, hash, key);
  }
  uncertain(key: string): void { this.db.prepare("UPDATE outbox SET state='unknown',attempts=attempts+1,retry_at=?+MIN(300000,3000*(1 << MIN(attempts,7))) WHERE key=?").run(Date.now(),key); }
  rateLimited(row:Delivery):void{
    this.db.prepare(`UPDATE outbox SET state='pending',attempt_payload=?,attempt_hash=?,
      first_attempt_at=CASE WHEN message_id IS NULL THEN 0 ELSE first_attempt_at END,
      attempts=attempts+1,retry_at=?+MIN(300000,3000*(1 << MIN(attempts,7))) WHERE key=?`)
      .run(row.attempt_payload,row.attempt_hash,Date.now(),row.key);
  }
  deliveredId(key: string): string | undefined { return (this.db.prepare('SELECT message_id FROM outbox WHERE key=?').get(key) as {message_id?: string} | undefined)?.message_id; }
  hasOutbox(key: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM outbox WHERE key=?').get(key)); }
  hasPendingWork(now = Date.now()): boolean {
    if (this.db.prepare("SELECT 1 FROM inbox WHERE state IN ('pending','unknown') AND retry_at<=? LIMIT 1").get(now)) return true;
    if (this.db.prepare("SELECT 1 FROM outbox WHERE state IN ('pending','unknown') AND retry_at<=? AND NOT EXISTS(SELECT 1 FROM cot_streams c WHERE c.key=outbox.cot_key AND c.state IN ('ready','active','dispatching') AND c.message_id IS NULL AND c.confirmed IS NULL) AND (after_key IS NULL OR EXISTS(SELECT 1 FROM outbox parent WHERE parent.key=outbox.after_key AND parent.state='sent')) LIMIT 1").get(now)) return true;
    if (this.db.prepare("SELECT 1 FROM cot_streams WHERE state='ready' AND retry_at<=? LIMIT 1").get(now)) return true;
    return false;
  }
  pruneExpired(now = Date.now()): void {
    this.db.prepare('DELETE FROM actions WHERE expires_at<?').run(new Date(now).toISOString());
    this.db.prepare("DELETE FROM meta WHERE key LIKE 'newDraft:%' AND NOT EXISTS (SELECT 1 FROM actions WHERE request_id = SUBSTR(meta.key, 10))").run();
    const inboxCutoff = new Date(now - 30 * 24 * 3600_000).toISOString();
    this.db.prepare(
      "DELETE FROM inbox WHERE state IN ('done','ignored','failed') AND COALESCE(updated_at, created_at) < ? AND NOT EXISTS (SELECT 1 FROM origins WHERE origins.inbox_id = inbox.id)"
    ).run(inboxCutoff);
    const retryRows = this.db.prepare(
      "SELECT key, value FROM meta WHERE key LIKE 'discoverRetry:%' OR key LIKE 'attachmentRetry:%'"
    ).all() as { key: string; value: string }[];
    const deleteMeta = this.db.prepare('DELETE FROM meta WHERE key=?');
    for (const row of retryRows) {
      const ts = Number(row.value);
      if (Number.isFinite(ts) && ts < now) deleteMeta.run(row.key);
    }
    if (now - this.lastCheckpointAt >= 24 * 3600_000) {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.lastCheckpointAt = now;
    }
  }
  action(threadId: string, chatId: string, requestId: string, payload: unknown): string {
    const json = JSON.stringify(payload), token = stableId('action', threadId, chatId, requestId, json);
    // A still-pending request keeps its card usable; resolved requests are checked again on click.
    this.db.prepare('INSERT INTO actions VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(token) DO UPDATE SET expires_at=excluded.expires_at').run(token, threadId, chatId, requestId, json, new Date(Date.now()+24*3600000).toISOString());
    return token;
  }
  getAction(token: string): Action | undefined { return this.db.prepare('SELECT * FROM actions WHERE token=?').get(token) as unknown as Action | undefined; }
  actionMessage(threadId: string, requestId: string, messageId: string): void { this.db.prepare('UPDATE actions SET message_id=? WHERE thread_id=? AND request_id=?').run(messageId, threadId, requestId); }
  group(threadId: string): {nonce: string;state:string;chat_id:string|null;created_at:string} {
    this.db.prepare("INSERT OR IGNORE INTO groups VALUES(?,?,'pending',NULL,?)").run(threadId, randomUUID(), new Date().toISOString());
    return this.db.prepare('SELECT * FROM groups WHERE thread_id=?').get(threadId) as unknown as {nonce:string;state:string;chat_id:string|null;created_at:string};
  }
  groupState(threadId: string, state: string, chatId?: string): void { this.db.prepare('UPDATE groups SET state=?,chat_id=COALESCE(?,chat_id) WHERE thread_id=?').run(state, chatId ?? null, threadId); }
  managedGroupThread(chatId: string): string | undefined {
    return (this.db.prepare('SELECT thread_id FROM groups WHERE chat_id=?').get(chatId) as { thread_id?: string } | undefined)?.thread_id;
  }
  recordTurnUsage(threadId: string, turnId: string, usage: TokenUsage): void {
    const input = Math.max(0, Math.trunc(usage.inputTokens));
    const output = Math.max(0, Math.trunc(usage.outputTokens));
    const cached = Math.max(0, Math.trunc(usage.cachedInputTokens ?? 0));
    const created = Math.max(0, Math.trunc(usage.cacheCreationTokens ?? 0));
    if (input === 0 && output === 0) return;
    this.db.prepare(`INSERT INTO thread_turn_usage(thread_id,turn_id,input_tokens,output_tokens,cached_input_tokens,cache_creation_tokens)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(thread_id,turn_id) DO UPDATE SET
        input_tokens=MAX(thread_turn_usage.input_tokens,excluded.input_tokens),
        output_tokens=MAX(thread_turn_usage.output_tokens,excluded.output_tokens),
        cached_input_tokens=MAX(thread_turn_usage.cached_input_tokens,excluded.cached_input_tokens),
        cache_creation_tokens=MAX(thread_turn_usage.cache_creation_tokens,excluded.cache_creation_tokens)`)
      .run(threadId, turnId, input, output, cached, created);
  }
  threadTokenTotals(threadId: string): TokenUsage | undefined {
    const row = this.db.prepare(`SELECT SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens, SUM(cache_creation_tokens) AS cache_creation_tokens
      FROM thread_turn_usage WHERE thread_id=?`).get(threadId) as {
        input_tokens: number | null; output_tokens: number | null;
        cached_input_tokens: number | null; cache_creation_tokens: number | null;
      } | undefined;
    if (!row || (row.input_tokens === null && row.output_tokens === null)) return undefined;
    const inputTokens = Number(row.input_tokens ?? 0);
    const outputTokens = Number(row.output_tokens ?? 0);
    if (inputTokens <= 0 && outputTokens <= 0) return undefined;
    return {
      inputTokens,
      outputTokens,
      cachedInputTokens: Number(row.cached_input_tokens ?? 0),
      cacheCreationTokens: Number(row.cache_creation_tokens ?? 0),
    };
  }
}
