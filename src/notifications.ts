export const DEFAULT_NOTIFICATION_TIMEZONE='Asia/Shanghai';
export const NOTIFY_HELP=[
  '管理你在本部署所有会话的回复 @ 提醒。',
  '- `/notify at status` 查看状态、暂停截止时间和时区。',
  '- `/notify at off` 长期关闭，保留暂停和免打扰设置。',
  '- `/notify at on` 开启并清除临时暂停，保留每日免打扰。',
  '- `/notify at snooze 2h` 暂停一段时间，也支持 `30m`、`1h30m`。',
  '- `/notify at until YYYY-MM-DD HH:mm` 暂停到指定未来时间。',
  '- `/notify at quiet 23:00-08:00` 设置每日免打扰，可跨午夜。',
  '- `/notify at quiet off` 清除每日免打扰。',
  '',
  '只修改你自己的设置。回复正文、审批和问答照常同步。',
].join('\n');

export interface NotificationPolicy {
  enabled:boolean;
  timezone:string;
  snoozeUntil?:number;
  quiet?:{start:number;end:number};
}
export interface NotificationRevision { changedAt:number; policy:NotificationPolicy }
export const defaultNotificationPolicy=(timezone:string):NotificationPolicy=>({enabled:true,timezone});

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

export function notificationStatus(policy:NotificationPolicy,now:number):string {
  const reason=suppression(policy,now);
  const snooze=policy.snoozeUntil!==undefined?formatter(policy.timezone).format(policy.snoozeUntil):undefined;
  return [
    reason?`当前 @ 提醒已暂停（${reason}）。`:'当前允许 @ 提醒。',
    `长期设置 · ${policy.enabled?'开启':'关闭'}`,
    `临时暂停 · ${snooze?((policy.snoozeUntil??0)>now?`至 ${snooze}`:`已于 ${snooze} 到期`):'无'}`,
    `每日免打扰 · ${policy.quiet?`${clockText(policy.quiet.start)}–${clockText(policy.quiet.end)}`:'关闭'}`,
    `时区 · ${policy.timezone}`,
    '设置对你在本部署的所有会话生效，正文照常同步。',
  ].join('\n\n');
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
