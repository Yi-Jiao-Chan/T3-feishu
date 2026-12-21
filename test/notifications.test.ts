import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyNotificationCommand,
  defaultNotificationPolicy,
  isNotificationResetCommand,
  mergeNotificationHistory,
  notificationScopeChain,
  notificationScopeKey,
  notificationStatus,
  suppressQueuedNotification,
} from '../src/notifications.js';

const now=Date.parse('2026-12-09T14:00:00.000Z');
const defaultPolicy=defaultNotificationPolicy('Asia/Shanghai');
const command=(text:string,policy=defaultPolicy)=>applyNotificationCommand(policy,text.split(' '),now);

test('notification options compose and keep absolute expiry dates',()=>{
  const quiet=command('at quiet 23:00-08:00')!;
  assert.deepEqual(quiet.quiet,{start:1380,end:480});
  const paused=command('at snooze 1h30m',quiet)!;
  assert.equal(paused.snoozeUntil,now+90*60_000);
  assert.equal(command('at until 2026-12-10 08:00')!.snoozeUntil,Date.parse('2026-12-10T00:00Z'));
  const off=command('at off',paused)!;
  assert.equal(off.enabled,false);
  assert.equal(off.snoozeUntil,paused.snoozeUntil);
  assert.deepEqual(off.quiet,quiet.quiet);
  assert.equal(command('at status',off),off);
  assert.match(notificationStatus(off,now),/长期关闭/);
  assert.match(notificationStatus(off,now),/2026-12-09 23:30/);
  assert.deepEqual(command('at quiet off',off),{...off,quiet:undefined});
  assert.deepEqual(command('at on',off),{...quiet,snoozeUntil:undefined});
});

test('invalid or ambiguous input leaves notification settings intact',()=>{
  const invalid=[
    'notify off','at off ou_other','at status extra','at snooze 0m','at snooze -2h','at snooze 1h2','at snooze 1d',
    'at snooze 9999999h','at until 2026-12-09 22:00','at until 2027-02-29 09:00','at until 0000-12-10 08:00',
    'at quiet 8:00-09:00','at quiet 08:00-08:00','at quiet 23:00-24:00','at quiet off extra',
  ];
  for(const value of invalid)assert.equal(command(value),undefined,value);
  const eastern=defaultNotificationPolicy('America/New_York');
  assert.equal(command('at until 2027-03-14 02:30',eastern),undefined);
  assert.equal(command('at until 2027-11-07 01:30',eastern),undefined);
  assert.equal(command('at until 2027-11-07 02:30',eastern)?.snoozeUntil,Date.parse('2027-11-07T07:30Z'));
});

test('quiet windows include the start and exclude the end and cross midnight',()=>{
  const quiet=command('at quiet 23:00-08:00')!;
  const checks=[['14:59:59.999',false],['15:00:00.000',true],['16:00:00.000',true],['23:59:59.999',true]] as const;
  for(const [clock,expected] of checks){
    const at=Date.parse(`2026-12-09T${clock}Z`);
    assert.equal(suppressQueuedNotification([],quiet,at,at),expected,clock);
  }
  const end=Date.parse('2026-12-10T00:00:00.000Z');
  assert.equal(suppressQueuedNotification([],quiet,end,end),false);
  assert.equal(suppressQueuedNotification([],quiet,Date.parse('2026-12-09T14:30Z'),end),true);
  const daytime=command('at quiet 08:00-09:00')!;
  assert.equal(suppressQueuedNotification([],daytime,end,end),true);
  assert.equal(suppressQueuedNotification([],daytime,end+60*60_000,end+60*60_000),false);
  const eastern=command('at quiet 01:00-02:00',defaultNotificationPolicy('America/New_York'))!;
  for(const seconds of ['2027-11-07T05:30Z','2027-11-07T06:30Z']){
    const at=Date.parse(seconds);
    assert.equal(suppressQueuedNotification([],eastern,at,at),true);
  }
});

test('a queued mention is suppressed across an expired snooze or off-on change',()=>{
  const snoozed=command('at snooze 30m')!;
  const history=[{changedAt:now+1000,policy:snoozed},{changedAt:now+2000,policy:defaultPolicy}];
  assert.equal(suppressQueuedNotification(history,defaultPolicy,now,now+3000),true);
  assert.equal(suppressQueuedNotification([{changedAt:now,policy:snoozed}],defaultPolicy,now+1,now+60*60_000),true);
  assert.equal(suppressQueuedNotification([{changedAt:now,policy:snoozed}],defaultPolicy,now+30*60_000,now+60*60_000),false);
  assert.equal(suppressQueuedNotification([
    {changedAt:now+1000,policy:{...defaultPolicy,enabled:false}},
    {changedAt:now+2000,policy:defaultPolicy},
  ],defaultPolicy,now,now+60*60_000),true);
});

test('scoped notification precedence merges topic > chat > global timelines and handles reset fallback', () => {
  assert.equal(isNotificationResetCommand(['at', 'reset']), true);
  assert.equal(isNotificationResetCommand(['at', 'reset', 'extra']), false);
  assert.equal(notificationScopeKey(undefined), '');
  assert.equal(notificationScopeKey({ chatId: 'oc_a' }), 'chat:oc_a');
  assert.equal(notificationScopeKey({ chatId: 'oc_a', rootId: 'om_root' }), 'topic:oc_a:om_root');
  assert.deepEqual(notificationScopeChain({ chatId: 'oc_a', rootId: 'om_root' }), [
    { kind: 'global', key: '' },
    { kind: 'chat', key: 'chat:oc_a' },
    { kind: 'topic', key: 'topic:oc_a:om_root' },
  ]);

  const off = { ...defaultPolicy, enabled: false };
  const on = { ...defaultPolicy, enabled: true };
  // 全局关闭但群聊开启：群优先级 > 全局，允许 @
  const chatOverridesGlobal = mergeNotificationHistory(
    [
      [{ id: 1, changedAt: now - 5_000, policy: off }],
      [{ id: 2, changedAt: now - 2_000, policy: on }],
    ],
    defaultPolicy,
    now,
  );
  assert.equal(suppressQueuedNotification(chatOverridesGlobal, defaultPolicy, now, now + 5_000), false, '群聊开启应覆盖全局关闭');

  // 话题关闭覆盖群聊开启：话题优先级 > 群聊 > 全局
  const topicOverridesChat = mergeNotificationHistory(
    [
      [{ id: 1, changedAt: now - 5_000, policy: on }],
      [{ id: 2, changedAt: now - 3_000, policy: on }],
      [{ id: 3, changedAt: now - 1_000, policy: off }],
    ],
    defaultPolicy,
    now,
  );
  assert.equal(suppressQueuedNotification(topicOverridesChat, defaultPolicy, now, now + 5_000), true, '话题关闭应覆盖群聊与全局');

  // 群聊原本开启（覆盖全局关闭），在排队期间执行 reset（policy=null）回落到全局关闭 -> 抑制 @
  const resetFallback = mergeNotificationHistory(
    [
      [{ id: 1, changedAt: now - 5_000, policy: off }],
      [
        { id: 2, changedAt: now - 2_000, policy: on },
        { id: 3, changedAt: now + 2_000, policy: null },
      ],
    ],
    defaultPolicy,
    now,
  );
  assert.equal(suppressQueuedNotification(resetFallback, defaultPolicy, now, now + 5_000), true, '群聊 reset 后应立刻回落到全局关闭');

  assert.match(notificationStatus(off, now, { scope: 'chat', source: 'chat' }), /当前群（独立覆盖/);
  assert.match(notificationStatus(off, now, { scope: 'topic', source: 'chat' }), /当前话题（继承所在群设置）/);
  assert.match(notificationStatus(on, now, { scope: 'chat', source: 'global', resetApplied: true }), /已清除当前群的独立设置/);
});
