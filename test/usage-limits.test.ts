import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatQuotaReset,
  parseProviderUsageLimits,
  selectProviderQuotaWindows,
} from '../src/usage-limits.js';

test('parses Antigravity T3 usageLimits and selects Gemini vs Claude/GPT pools', () => {
  const limits = parseProviderUsageLimits({
    instanceId: 'antigravity',
    driver: 'antigravity',
    models: [
      { slug: 'gemini-4-neon', aliases: ['default-neon'] },
      { slug: 'claude-opus-4-6' },
    ],
    usageLimits: {
      checkedAt: '2026-12-15T12:15:31.363Z',
      windows: [
        {
          id: 'gemini-5h',
          kind: 'session',
          label: 'Gemini Models · 5-hour',
          usedPercent: 15.93,
          resetsAt: '2026-12-15T12:40:45.000Z',
          windowDurationMins: 300,
        },
        {
          id: 'gemini-weekly',
          kind: 'weekly',
          label: 'Gemini Models · Weekly',
          usedPercent: 7.84,
          resetsAt: '2026-12-21T13:26:58.000Z',
          windowDurationMins: 10080,
        },
        {
          id: '3p-5h',
          kind: 'session',
          label: 'Claude and GPT models · 5-hour',
          usedPercent: 40,
          resetsAt: '2026-12-15T14:05:00.000Z',
          windowDurationMins: 300,
        },
        {
          id: '3p-weekly',
          kind: 'weekly',
          label: 'Claude and GPT models · Weekly',
          usedPercent: 10,
          windowDurationMins: 10080,
        },
      ],
    },
  });
  assert(limits);

  assert.deepEqual(selectProviderQuotaWindows(limits, 'default-neon', 'Gemini 4 Neon'), [
    { label: '5h', remainingPercent: 84, resetsAt: '2026-12-15T12:40:45.000Z' },
    { label: '7d', remainingPercent: 92, resetsAt: '2026-12-21T13:26:58.000Z' },
  ]);

  assert.deepEqual(selectProviderQuotaWindows(limits, 'claude-opus-4-6', 'Claude Opus 4.6'), [
    { label: '5h', remainingPercent: 60, resetsAt: '2026-12-15T14:05:00.000Z' },
    { label: '7d', remainingPercent: 90 },
  ]);
});

test('supports generic Codex/Claude T3 usageLimits and filters modelIds / individual cap', () => {
  const codex = parseProviderUsageLimits({
    instanceId: 'codex',
    driver: 'codex',
    usageLimits: {
      checkedAt: '2026-12-15T12:15:31.363Z',
      windows: [
        { id: 'individual', kind: 'monthly', label: 'Credits', usedPercent: 99 },
        { id: 'primary', kind: 'session', label: 'Session', usedPercent: 25, windowDurationMins: 300, resetsAt: '2026-12-15T15:00:00Z' },
        { id: 'secondary', kind: 'weekly', label: 'Weekly', usedPercent: 12, windowDurationMins: 10080, resetsAt: '2026-12-20T00:00:00Z' },
      ],
    },
  });
  assert.deepEqual(selectProviderQuotaWindows(codex, 'gpt-5.4'), [
    { label: '5h', remainingPercent: 75, resetsAt: '2026-12-15T15:00:00Z' },
    { label: '7d', remainingPercent: 88, resetsAt: '2026-12-20T00:00:00Z' },
  ]);

  const claude = parseProviderUsageLimits({
    instanceId: 'claudeAgent',
    driver: 'claudeAgent',
    usageLimits: {
      checkedAt: '2026-12-15T12:15:31.363Z',
      windows: [
        { id: 'opus-weekly', kind: 'weekly', label: 'Opus', usedPercent: 60, modelIds: ['claude-opus'] },
        { id: 'all-weekly', kind: 'weekly', label: 'All', usedPercent: 20 },
      ],
    },
  });
  assert.deepEqual(selectProviderQuotaWindows(claude, 'claude-sonnet'), [
    { label: '7d', remainingPercent: 80 },
  ]);
  assert.deepEqual(selectProviderQuotaWindows(claude, 'claude-opus'), [
    { label: '7d', remainingPercent: 40 },
  ]);
});

test('formats quota reset countdown cleanly across minutes, hours, days, and expiry', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(formatQuotaReset('2026-12-15T12:00:25Z', now), '<1m');
  assert.equal(formatQuotaReset('2026-12-15T12:34:10Z', now), '34m');
  assert.equal(formatQuotaReset('2026-12-15T13:20:00Z', now), '1h 20m');
  assert.equal(formatQuotaReset('2026-12-15T14:00:00Z', now), '2h');
  assert.equal(formatQuotaReset('2026-12-21T13:15:00Z', now), '6d 1h');
  assert.equal(formatQuotaReset('2026-12-21T12:00:00Z', now), '6d');
  assert.equal(formatQuotaReset('2026-12-15T12:00:00Z', now), undefined);
  assert.equal(formatQuotaReset('2026-12-15T11:59:00Z', now), undefined);
  assert.equal(formatQuotaReset('invalid', now), undefined);
  assert.equal(formatQuotaReset(undefined, now), undefined);
});

test('shortWindowLabel formats sub-hour and non-integer-hour session windows accurately', () => {
  const short30 = parseProviderUsageLimits({
    instanceId: 'custom-a',
    driver: 'custom',
    usageLimits: {
      windows: [{ id: 'w-30m', kind: 'session', label: '30m', usedPercent: 10, windowDurationMins: 30 }],
    },
  });
  const short90 = parseProviderUsageLimits({
    instanceId: 'custom-b',
    driver: 'custom',
    usageLimits: {
      windows: [{ id: 'w-90m', kind: 'session', label: '90m', usedPercent: 25, windowDurationMins: 90 }],
    },
  });
  assert.deepEqual(selectProviderQuotaWindows(short30, 'any'), [{ label: '30m', remainingPercent: 90 }]);
  assert.deepEqual(selectProviderQuotaWindows(short90, 'any'), [{ label: '1h30m', remainingPercent: 75 }]);
});
