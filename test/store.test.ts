import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../src/store.js';
import { card } from '../src/cards.js';
import { decisionLabel } from '../src/bridge.js';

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
