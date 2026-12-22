import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/store.js';
import { card } from '../src/cards.js';
import { decisionLabel } from '../src/bridge.js';
import { defaultNotificationPolicy } from '../src/notifications.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 't3-feishu-store-'));
  const store = new Store(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return store;
}

test('old unacknowledged sends stop automatic creation without starving new cards', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);
  for (let i = 0; i < 50; i++) {
    store.stage(`old-${i}`, { chatId: 'old' }, card('old', 'old'));
  }
  for (const row of store.deliveries()) {
    store.delivering(row.key, row.payload, row.hash);
    store.uncertain(row.key);
  }
  t.mock.timers.tick(51 * 60_000);
  store.stage('fresh', { chatId: 'fresh' }, card('fresh', 'fresh'));
  assert.deepEqual(store.deliveries().map(row => row.key), ['fresh']);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM outbox WHERE state='needs-review'").get()?.n, 50);
});

test('a failed PATCH backs off so a healthy new conversation can send', t => {
  const store = fixture(t);
  store.stage('existing', { chatId: 'one' }, card('v1', 'v1'));
  const original = store.deliveries()[0]!;
  store.delivered(original.key, 'message-1', original.hash);
  store.stage('existing', { chatId: 'one' }, card('v2', 'v2'));
  store.uncertain('existing');
  store.stage('new', { chatId: 'two' }, card('new', 'new'));
  assert.deepEqual(store.deliveries().map(row => row.key), ['new']);
});

test('the deduplication window starts at first attempt, not while waiting in the queue', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);
  store.stage('delayed', { chatId: 'one' }, card('queued', 'queued'));
  t.mock.timers.tick(2 * 3600_000);
  const row = store.deliveries()[0]!;
  store.delivering(row.key, row.payload, row.hash);
  store.uncertain(row.key);
  t.mock.timers.tick(4000);
  assert.equal(store.deliveries()[0]?.key, 'delayed');
});

test('pending approval buttons renew and expose the real authorization scope', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);
  const token = store.action('thread', 'chat', 'request', { decision: 'acceptForSession' });
  t.mock.timers.tick(25 * 3600_000);
  assert.equal(store.action('thread', 'chat', 'request', { decision: 'acceptForSession' }), token);
  assert(Date.parse(store.getAction(token)!.expires_at) > Date.now());
  assert.equal(decisionLabel('accept'), '允许一次');
  assert.equal(decisionLabel('acceptForSession'), '本会话允许');
  assert.equal(decisionLabel('acceptAlways'), '永久允许');
});

test('stage does not overwrite in-flight sending state and pruneExpired removes stale actions', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);
  store.stage('k1', { chatId: 'c1' }, card('v1', 'v1'));
  const first = store.deliveries()[0]!;
  store.delivered('k1', 'msg-1', first.hash);

  // Simulate in-flight PATCH update while a newer revision is staged concurrently.
  store.stage('k1', { chatId: 'c1' }, card('v2', 'v2'));
  const second = store.deliveries()[0]!;
  store.delivering('k1', second.payload, second.hash);
  store.stage('k1', { chatId: 'c1' }, card('v3', 'v3'));
  assert.equal(store.db.prepare('SELECT state FROM outbox WHERE key=?').get('k1')?.state, 'sending');
  // Once v2 finishes delivering, delivered() detects hash mismatch and re-queues v3.
  store.delivered('k1', 'msg-1', second.hash);
  assert.equal(store.db.prepare('SELECT state FROM outbox WHERE key=?').get('k1')?.state, 'pending');

  const expiredToken = store.action('t1', 'c1', 'r1', { decision: 'accept' });
  t.mock.timers.tick(25 * 3600_000);
  const freshToken = store.action('t1', 'c1', 'r2', { decision: 'accept' });
  store.pruneExpired(Date.now());
  assert.equal(store.getAction(expiredToken), undefined);
  assert(store.getAction(freshToken));
});

test('delivered clears attempt payload/hash on sent and hasPendingWork skips blocked or deferred rows', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const store = fixture(t);

  store.stage('parent', { chatId: 'c1' }, card('p', 'p'));
  const parent = store.deliveries()[0]!;
  store.delivering('parent', parent.payload, parent.hash);
  store.delivered('parent', 'om_parent', parent.hash);
  const sentRow = store.db.prepare('SELECT state, attempt_payload, attempt_hash FROM outbox WHERE key=?').get('parent') as {
    state: string; attempt_payload: string | null; attempt_hash: string | null;
  };
  assert.equal(sentRow.state, 'sent');
  assert.equal(sentRow.attempt_payload, null);
  assert.equal(sentRow.attempt_hash, null);

  // Child blocked by a needs-review parent must not wake hasPendingWork.
  store.stage('stuck-parent', { chatId: 'c1' }, card('s', 's'));
  store.db.prepare("UPDATE outbox SET state='needs-review' WHERE key='stuck-parent'").run();
  store.stage('blocked-child', { chatId: 'c1' }, card('c', 'c'), undefined, 'stuck-parent');
  assert.equal(store.hasPendingWork(Date.now()), false);

  // Deferred inbox row backs off exponentially and respects retry_at.
  store.accept('message', 'in-1', {
    id: 'om_1', appId: 'cli_a', senderId: 'ou_1', chatId: 'c1', isPrivate: true, mentioned: false, text: 'hi', resources: [],
  });
  assert.equal(store.hasPendingWork(Date.now()), true);
  store.deferInbox('in-1'); // +3s
  assert.equal(store.pending(Date.now()).length, 0);
  assert.equal(store.hasPendingWork(Date.now()), false);
  t.mock.timers.tick(3_000);
  assert.equal(store.pending(Date.now()).length, 1);
  assert.equal(store.hasPendingWork(Date.now()), true);
  store.deferInbox('in-1'); // +6s
  t.mock.timers.tick(5_000);
  assert.equal(store.pending(Date.now()).length, 0);
  t.mock.timers.tick(1_000);
  assert.equal(store.pending(Date.now()).length, 1);

  // Nested transaction rolls back atomically on error.
  assert.throws(() => {
    store.transaction(() => {
      store.bind('t-tx', { chatId: 'c-tx' }, 'Tx', new Date().toISOString());
      store.prepare('in-1', 't-tx', { commandId: 'cmd', messageId: 'msg', text: 'hi', attachments: [] });
      throw new Error('boom');
    });
  }, /boom/);
  assert.equal(store.binding('t-tx'), undefined);
  assert.equal(store.isOrigin('msg'), false);
});

test('pruneExpired cleans old terminal inbox rows and expired retry meta without touching active or referenced rows', t => {
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const store = fixture(t);
  const incoming = (id: string) => ({
    id, appId: 'cli_a', senderId: 'ou_1', chatId: 'c1', isPrivate: true, mentioned: false, text: 'hi', resources: [],
  });

  store.accept('message', 'old-done', incoming('om_old_done'));
  store.state('old-done', 'done');
  store.accept('message', 'old-ignored', incoming('om_old_ignored'));
  store.state('old-ignored', 'ignored');
  store.accept('message', 'old-failed', incoming('om_old_failed'));
  store.state('old-failed', 'failed');
  store.accept('message', 'old-pending', incoming('om_old_pending'));
  store.accept('message', 'old-origin-done', incoming('om_old_origin'));
  store.prepare('old-origin-done', 't-1', { commandId: 'cmd-1', messageId: 't3-msg-1', text: 'hi', attachments: [] });
  store.state('old-origin-done', 'done');

  store.setMeta('discoverRetry:t-expired', String(start + 1000));
  store.setMeta('attachmentRetry:a-expired', String(start + 2000));
  store.setMeta('discoverRetry:t-future', String(start + 40 * 24 * 3600_000));
  store.setMeta('ownerId', 'ou_owner');
  store.action('', 'c1', 'draft-expired', { new: { draftId: 'draft-expired', rootId: '' } });
  store.setMeta('newDraft:draft-expired', '{"draftId":"draft-expired"}');

  // Advance 31 days
  t.mock.timers.tick(31 * 24 * 3600_000);
  store.action('', 'c1', 'draft-active', { new: { draftId: 'draft-active', rootId: '' } });
  store.setMeta('newDraft:draft-active', '{"draftId":"draft-active"}');
  store.accept('message', 'recent-done', incoming('om_recent_done'));
  store.state('recent-done', 'done');

  store.pruneExpired(Date.now());

  const inboxIds = (store.db.prepare('SELECT id FROM inbox ORDER BY id').all() as { id: string }[]).map(r => r.id);
  assert.deepEqual(inboxIds, ['old-origin-done', 'old-pending', 'recent-done'],
    'pruneExpired should delete 30d+ unreferenced terminal inbox rows while keeping pending, recent, and origin-referenced rows');
  assert.equal(store.meta('discoverRetry:t-expired'), undefined, 'expired discoverRetry meta should be deleted');
  assert.equal(store.meta('attachmentRetry:a-expired'), undefined, 'expired attachmentRetry meta should be deleted');
  assert.ok(store.meta('discoverRetry:t-future'), 'non-expired discoverRetry meta should be preserved');
  assert.equal(store.meta('newDraft:draft-expired'), undefined, 'expired newDraft meta should be deleted once its action expires');
  assert.ok(store.meta('newDraft:draft-active'), 'active newDraft meta should be preserved');
  assert.equal(store.meta('ownerId'), 'ou_owner', 'unrelated meta keys must be preserved');
});

test('migrates legacy notification_rules rows without scope column as global policies', t => {
  const directory = mkdtempSync(join(tmpdir(), 't3-feishu-notif-mig-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const legacyDb = new DatabaseSync(join(directory, 'bridge.sqlite'));
  legacyDb.exec(`
    CREATE TABLE notification_rules(id INTEGER PRIMARY KEY,user_id TEXT NOT NULL,changed_at INTEGER NOT NULL,policy TEXT NOT NULL);
    INSERT INTO notification_rules(user_id,changed_at,policy) VALUES('ou_legacy',1000,'{"enabled":false,"timezone":"Asia/Shanghai"}');
  `);
  legacyDb.close();

  const store = new Store(directory);
  t.after(() => store.close());
  const defaults = defaultNotificationPolicy('Asia/Shanghai');
  const globalCurrent = store.currentNotification('ou_legacy', undefined, defaults);
  assert.equal(globalCurrent.policy.enabled, false, '老库记录应自动迁移为全局策略');
  assert.equal(globalCurrent.source, 'global');
  assert.equal(globalCurrent.hasLocalOverride, true);

  const chatCurrent = store.currentNotification('ou_legacy', { chatId: 'oc_any' }, defaults);
  assert.equal(chatCurrent.policy.enabled, false, '群聊应默认继承迁移后的全局策略');
  assert.equal(chatCurrent.source, 'global');
  assert.equal(chatCurrent.hasLocalOverride, false);
});
