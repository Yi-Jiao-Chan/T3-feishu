export const DEFAULT_NOTIFICATION_TIMEZONE='Asia/Shanghai';
export const NOTIFY_HELP=[
  '管理你自己的回复 @ 提醒（按作用域独立生效）：',
  '- 在私聊发送：修改全局设置，对你在本部署的所有会话生效。',
  '- 在群聊发送：仅对当前群生效（优先级高于全局）。',
  '- 在话题发送：仅对当前话题生效（优先级：话题 > 群聊 > 全局）。',
  '',
  '可用指令：',
  '- `/notify at status` 查看当前生效状态、作用域、暂停截止时间和时区。',
  '- `/notify at off` 长期关闭，保留暂停和免打扰设置。',
  '- `/notify at on` 开启并清除临时暂停，保留每日免打扰。',
  '- `/notify at snooze 2h` 暂停一段时间，也支持 `30m`、`1h30m`。',
  '- `/notify at until YYYY-MM-DD HH:mm` 暂停到指定未来时间。',
  '- `/notify at quiet 23:00-08:00` 设置每日免打扰，可跨午夜。',
  '- `/notify at quiet off` 清除每日免打扰。',
  '- `/notify at reset` 清除当前群/话题的独立设置（私聊则重置全局设置）。',
  '',
  '只修改你自己的设置。回复正文、审批和问答照常同步。',
].join('\n');

export type NotificationScopeKind = 'global' | 'chat' | 'topic';
export type NotificationPolicySource = NotificationScopeKind | 'default';
export interface NotificationPolicy {
  enabled:boolean;
  timezone:string;
  snoozeUntil?:number;
  quiet?:{start:number;end:number};
}
export interface NotificationRevision { changedAt:number; policy:NotificationPolicy }
export interface ScopedNotificationEntry { changedAt:number; id?:number; policy:NotificationPolicy|null }
export interface NotificationStatusOptions {
  scope?:NotificationScopeKind;
  source?:NotificationPolicySource;
  resetApplied?:boolean;
}
export const defaultNotificationPolicy=(timezone:string):NotificationPolicy=>({enabled:true,timezone});

export function notificationScopeKey(target?:{chatId:string;rootId?:string}):string {
  if(!target)return '';
  return target.rootId?`topic:${target.chatId}:${target.rootId}`:`chat:${target.chatId}`;
}

export function notificationScopeChain(
  target?:{chatId:string;rootId?:string},
):{kind:NotificationScopeKind;key:string}[] {
  const chain:{kind:NotificationScopeKind;key:string}[]=[{kind:'global',key:''}];
  if(!target)return chain;
  chain.push({kind:'chat',key:`chat:${target.chatId}`});
  if(target.rootId)chain.push({kind:'topic',key:`topic:${target.chatId}:${target.rootId}`});
  return chain;
}

export function isNotificationResetCommand(args:string[]):boolean {
  return args.length===2&&args[0]==='at'&&args[1]==='reset';
}

const minuteMs=60_000;
const minuteOfDay=(clock:string):number|undefined=>{
  const match=/^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  if(match)return Number(match[1])*60+Number(match[2]);
};
const clockText=(minute:number)=>[Math.floor(minute/60),minute%60].map(n=>String(n).padStart(2,'0')).join(':');
const formatters=new Map<string,Intl.DateTimeFormat>();
function formatter(timezone:string):Intl.DateTimeFormat {
  let value=formatters.get(timezone);
  if(!value){
    if(!timezone||timezone==='Local'||/^[+-]/.test(timezone))throw new Error('Invalid notification timezone');
    value=new Intl.DateTimeFormat('sv-SE',{
      timeZone:timezone,calendar:'iso8601',numberingSystem:'latn',hourCycle:'h23',
      year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',
    });
    formatters.set(timezone,value);
  }
  return value;
}
export function validateNotificationTimezone(timezone:string):void { formatter(timezone); }

function localTime(value:string,timezone:string):number|undefined {
  if(!/^\d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d$/.test(value))return;
  const wall=Date.parse(value.replace(' ','T')+':00Z');
  if(!Number.isFinite(wall)||new Date(wall).getUTCFullYear()<100||new Date(wall).toISOString().slice(0,16)!==value.replace(' ','T'))return;
  const fmt=formatter(timezone);
  const candidates=new Set<number>();
  // Round-trip the offsets on both sides of local transitions. Zero or two
  // matches mean this wall-clock time is missing or ambiguous.
  for(let hours=-48;hours<=48;hours++){
    const sample=wall+hours*60*minuteMs;
    const local=fmt.format(sample);
    const offset=Date.parse(local.replace(' ','T')+':00Z')-sample;
    if(!Number.isFinite(offset))continue;
    const candidate=wall-offset;
    if(fmt.format(candidate)===value)candidates.add(candidate);
  }
  return candidates.size===1?[...candidates][0]:undefined;
}

function durationMs(text:string):number|undefined {
  const source=text.replace(/^\+/,'');
  const factors:Record<string,number>={ns:1e-6,us:1e-3,'µs':1e-3,'μs':1e-3,ms:1,s:1000,m:minuteMs,h:60*minuteMs};
  const pattern=/((?:\d+(?:\.\d*)?|\.\d+))(ns|us|µs|μs|ms|s|m|h)/gy;
  let end=0,total=0;
  for(const match of source.matchAll(pattern)){
    end=match.index+match[0].length;
    total+=Number(match[1])*factors[match[2]!]!;
  }
  if(end===source.length&&total>0&&total<=9_223_372_036_854.775)return Math.ceil(total);
}

export function applyNotificationCommand(policy:NotificationPolicy,args:string[],now:number):NotificationPolicy|undefined {
  if(args[0]!=='at')return;
  const action=args[1];
  if(args.length===2){
    if(action==='status')return policy;
    if(action==='off')return {...policy,enabled:false};
    if(action==='on')return {...policy,enabled:true,snoozeUntil:undefined};
  }
  if(action==='snooze'&&args.length===3){
    const duration=durationMs(args[2]!);
    if(duration!==undefined)return {...policy,snoozeUntil:now+duration};
  }
  if(action==='until'&&args.length===4){
    const deadline=localTime(args.slice(2).join(' '),policy.timezone);
    if(deadline!==undefined&&deadline>now)return {...policy,snoozeUntil:deadline};
  }
  if(action==='quiet'&&args.length===3){
    if(args[2]==='off')return {...policy,quiet:undefined};
    const clocks=args[2]!.split('-');
    if(clocks.length!==2)return;
    const start=minuteOfDay(clocks[0]!),end=minuteOfDay(clocks[1]!);
    if(start!==undefined&&end!==undefined&&start!==end)return {...policy,quiet:{start,end}};
  }
}

function inQuietHours(policy:NotificationPolicy,at:number):boolean {
  if(!policy.quiet)return false;
  const clock=formatter(policy.timezone).format(at).slice(-5);
  const minute=minuteOfDay(clock)!;
  const {start,end}=policy.quiet;
  return start<end?minute>=start&&minute<end:minute>=start||minute<end;
}
function suppression(policy:NotificationPolicy,at:number):string|undefined {
  if(!policy.enabled)return '长期关闭';
  if((policy.snoozeUntil??0)>at)return '临时暂停';
  if(inQuietHours(policy,at))return '每日免打扰';
}

function scopeSummary(options?:NotificationStatusOptions):{line:string;footer:string} {
  const scope=options?.scope??'global';
  const source=options?.source??(scope==='global'?'global':'default');
  if(scope==='global'){
    return {
      line:source==='global'?'作用域 · 全局（私聊设置）':'作用域 · 全局（默认）',
      footer:'全局设置对你在本部署的所有会话生效（群聊/话题单独设置优先级更高），正文照常同步。',
    };
  }
  const targetName=scope==='topic'?'当前话题':'当前群';
  const parentName=source==='chat'?'所在群':source==='global'?'全局':'默认';
  if(source===scope){
    return {
      line:`作用域 · ${targetName}（独立覆盖，优先级高于${scope==='topic'?'群聊与全局':'全局'}）`,
      footer:`仅对${targetName}生效；发送 \`/notify at reset\` 可恢复继承${scope==='topic'?'上级':'全局'}设置，正文照常同步。`,
    };
  }
  return {
    line:`作用域 · ${targetName}（继承${parentName}设置）`,
    footer:`当前未对${targetName}单独覆盖；在此发送 \`/notify at ...\` 仅对${targetName}生效，正文照常同步。`,
  };
}

export function notificationStatus(policy:NotificationPolicy,now:number,options?:NotificationStatusOptions):string {
  const reason=suppression(policy,now);
  const snooze=policy.snoozeUntil!==undefined?formatter(policy.timezone).format(policy.snoozeUntil):undefined;
  const scope=scopeSummary(options);
  const lines=[
    ...(options?.resetApplied?[options.scope==='global'?'已重置全局 @ 提醒设置为默认。':`已清除${options.scope==='topic'?'当前话题':'当前群'}的独立设置，恢复继承上级设置。`]:[]),
    reason?`当前 @ 提醒已暂停（${reason}）。`:'当前允许 @ 提醒。',
    scope.line,
    `长期设置 · ${policy.enabled?'开启':'关闭'}`,
    `临时暂停 · ${snooze?((policy.snoozeUntil??0)>now?`至 ${snooze}`:`已于 ${snooze} 到期`):'无'}`,
    `每日免打扰 · ${policy.quiet?`${clockText(policy.quiet.start)}–${clockText(policy.quiet.end)}`:'关闭'}`,
    `时区 · ${policy.timezone}`,
    scope.footer,
  ];
  return lines.join('\n\n');
}

// 按作用域优先级（数组索引越高优先级越高：global < chat < topic）归并历史时间线，
// 任何时刻取最高优先级层的非空覆盖，清除覆盖（null）后自动回落到低优先级层或默认值。
export function mergeNotificationHistory(
  layers:ScopedNotificationEntry[][],
  defaults:NotificationPolicy,
  since:number,
):NotificationRevision[] {
  const state:(NotificationPolicy|null)[]=layers.map(()=>null);
  let initialAt=-Infinity;
  const later:{layer:number;changedAt:number;id:number;policy:NotificationPolicy|null}[]=[];
  for(let layer=0;layer<layers.length;layer++){
    for(const entry of layers[layer]!){
      if(entry.changedAt<=since){
        state[layer]=entry.policy;
        if(entry.changedAt>initialAt)initialAt=entry.changedAt;
      }else{
        later.push({layer,changedAt:entry.changedAt,id:entry.id??0,policy:entry.policy});
      }
    }
  }
  const effective=():NotificationPolicy|undefined=>{
    for(let i=state.length-1;i>=0;i--){
      const value=state[i];
      if(value)return value;
    }
  };
  const result:NotificationRevision[]=[];
  const initialPolicy=effective();
  if(initialPolicy&&Number.isFinite(initialAt))result.push({changedAt:initialAt,policy:initialPolicy});
  later.sort((a,b)=>a.changedAt-b.changedAt||a.id-b.id||a.layer-b.layer);
  for(const event of later){
    state[event.layer]=event.policy;
    result.push({changedAt:event.changedAt,policy:effective()??defaults});
  }
  return result;
}

function suppressedBetween(policy:NotificationPolicy,from:number,through:number):boolean {
  if(from>through)return false;
  if(suppression(policy,from)||inQuietHours(policy,through))return true;
  if(!policy.quiet)return false;
  // Quiet hours use minute precision. A waiting reply crossing two days
  // necessarily encountered the daily window, including a clock change.
  if(through-from>=48*60*minuteMs)return true;
  const {start,end}=policy.quiet;
  const windowMinutes=start<end?end-start:1440-start+end;
  // 步长不超过静默窗长度与 30 分钟，既能将 48h 扫描从 2880 次降到 ~96 次，也不会跳过窗口。
  const stepMinutes=Math.max(1,Math.min(windowMinutes,30));
  const stepMs=stepMinutes*minuteMs;
  for(let ts=(Math.floor(from/minuteMs)+1)*minuteMs;ts<=through;ts+=stepMs){
    if(inQuietHours(policy,ts))return true;
  }
  return false;
}

export function suppressQueuedNotification(
  history:NotificationRevision[],initial:NotificationPolicy,since:number,now:number,
):boolean {
  let policy=initial,from=since;
  for(const revision of history){
    if(suppressedBetween(policy,from,revision.changedAt-1))return true;
    policy=revision.policy;
    from=Math.max(since,revision.changedAt);
  }
  return suppressedBetween(policy,from,now);
}
