import test from 'node:test';
import assert from 'node:assert/strict';
import { formatQuotaReset, parseAgyUsageJson, selectAgyQuotaGroup } from '../src/agy-quota.js';

test('parses agy usage --json groups, selects matching model group, and formats reset times', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9223, reset_time: '2026-12-21T13:26:58Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8491, reset_time: '2026-12-15T12:40:45Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.45 },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.12, reset_time: '2026-12-15T14:05:00Z' },
            ],
          },
        ],
      },
    },
  });

  const snapshot = parseAgyUsageJson(sample, 1000);
  assert(snapshot);
  assert.equal(snapshot.gemini?.fiveHour?.remainingPercent, 85);
  assert.equal(snapshot.gemini?.weekly?.remainingPercent, 92);
  assert.equal(snapshot.thirdParty?.fiveHour?.remainingPercent, 12);
  assert.equal(snapshot.thirdParty?.weekly?.remainingPercent, 45);

  const gemini = selectAgyQuotaGroup(snapshot, 'Gemini 4 Neon');
  assert.equal(gemini?.fiveHour?.remainingPercent, 85);
  assert.equal(formatQuotaReset(gemini?.fiveHour?.resetTime, '5h', 'Asia/Shanghai'), '20:40 重置');
  assert.equal(formatQuotaReset(gemini?.weekly?.resetTime, 'weekly', 'Asia/Shanghai'), '12-21 重置');

  const thirdParty = selectAgyQuotaGroup(snapshot, 'Claude Opus 5.5');
  assert.equal(thirdParty?.fiveHour?.remainingPercent, 12);
  assert.equal(formatQuotaReset(thirdParty?.fiveHour?.resetTime, '5h', 'Asia/Shanghai'), '22:05 重置');
});
