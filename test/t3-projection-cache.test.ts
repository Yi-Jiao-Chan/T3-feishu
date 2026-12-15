import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectionCache } from '../src/t3-projection-cache.js';

function seedProjection(cache: ProjectionCache, threadId: string, sequence = 10) {
  cache.watch(threadId, sequence);
  cache.applySnapshot(threadId, {
    projection: { thread: { id: threadId, title: 'T' }, messages: [], turnItems: [], visibleTurnItems: [] },
    historyCursor: 'cur-1',
    hasMoreHistory: true,
  }, sequence);
  cache.setHistory(threadId, 'cur-1', { messages: [{ id: 'h-1' }], items: [], subagents: [] });
}

test('ProjectionCache evicts oldest watched thread past 64 and cascades to projections and history', () => {
  const cache = new ProjectionCache();
  for (let i = 0; i < 64; i++) {
    seedProjection(cache, `t-${i}`, i + 1);
  }
  assert.ok(cache.getProjection('t-0'), 'first thread projection should exist before eviction');
  assert.ok(cache.getHistory('t-0'), 'first thread history should exist before eviction');

  const evicted = cache.watch('t-64', 65);
  assert.equal(evicted, 't-0', '65th watched thread should evict oldest thread t-0');
  assert.equal(cache.watchedSequence('t-0'), undefined, 'evicted thread should be removed from watched map');
  assert.equal(cache.getProjection('t-0'), undefined, 'evicted thread projection must be cleared');
  assert.equal(cache.getHistory('t-0'), undefined, 'evicted thread history must be cleared');
  assert.equal(cache.watchedSequence('t-64'), 65, 'new thread should be watched');
});

test('ProjectionCache ignores projectionNoise while advancing cached sequence', () => {
  const cache = new ProjectionCache();
  seedProjection(cache, 't-1', 10);

  const outcome = cache.applyEvent('t-1', { type: 'thread.visit-recorded', payload: {} }, 15);
  assert.equal(outcome, 'ignored', 'noise event must return ignored');
  assert.equal(cache.getProjection('t-1')?.sequence, 15, 'noise event must advance projection sequence');
  assert.ok(cache.getHistory('t-1'), 'noise event must not drop cached history');
});

test('ProjectionCache invalidates on rollback, out-of-order sequence, unknown event, and missing payload.id', () => {
  const cache = new ProjectionCache();

  // checkpoint.rollback-requested clears both projection and history
  seedProjection(cache, 't-rb', 10);
  assert.equal(cache.applyEvent('t-rb', { type: 'checkpoint.rollback-requested', payload: {} }, 11), 'invalidate',
    'rollback event must return invalidate');
  assert.equal(cache.getProjection('t-rb'), undefined, 'rollback must delete cached projection');
  assert.equal(cache.getHistory('t-rb'), undefined, 'rollback must delete cached history');

  // Out-of-order sequence < entry.sequence invalidates projection
  seedProjection(cache, 't-ooo', 20);
  assert.equal(cache.applyEvent('t-ooo', { type: 'message.created', payload: { id: 'm-1' } }, 19), 'invalidate',
    'out-of-order sequence must return invalidate');
  assert.equal(cache.getProjection('t-ooo'), undefined, 'out-of-order sequence must drop cached projection');

  // Unknown event type invalidates projection
  seedProjection(cache, 't-unk', 10);
  assert.equal(cache.applyEvent('t-unk', { type: 'unknown.event', payload: { id: 'x-1' } }, 11), 'invalidate',
    'unknown event type must return invalidate');
  assert.equal(cache.getProjection('t-unk'), undefined, 'unknown event must drop cached projection');

  // Missing payload.id invalidates projection
  seedProjection(cache, 't-noid', 10);
  assert.equal(cache.applyEvent('t-noid', { type: 'message.created', payload: {} }, 11), 'invalidate',
    'entity event without payload.id must return invalidate');
  assert.equal(cache.getProjection('t-noid'), undefined, 'missing payload.id must drop cached projection');
});
