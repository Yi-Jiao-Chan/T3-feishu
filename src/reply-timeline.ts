import type { ChatMessage, Json } from './types.js';

type Placement = NonNullable<ChatMessage['replyPlacement']>;
type Entry = {
  kind:'answer'; id:string; text:string; phase:unknown; async:boolean; deferFinal:boolean; provisionalFinal:boolean;
} | { kind:'steer'|'reasoning'|'pause'|'answered'|'work'; tool?:string; continuesWork?:boolean };

const settledStatuses=new Set(['completed','failed','interrupted','cancelled']);
const pauses=new Set(['user_input_request','approval_request','secret_request','link_request','feedback_request','handoff_request']);
const interimNarration=/^(?:now )?(?:let me (?:check|inspect|run|look|work|search)|i(?:['’]ll| will| am|['’]m) (?:now |still |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|write|build|wait|continue|watch|review|try)|(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|writing|building|waiting|continuing|watching|reviewing|investigating|analyzing)\b)/i;
const zhInterimNarration=/^(?:好的|明白|收到|了解|行|嗯|没问题)?[，,。！!：:\s]*(?:我先|让我|接下来|下面我|现在我|正在|我去|我来|先帮你|先帮您|先看|先查|稍等|已分派|已经分派|正在等待)/;
const richText=/(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const listLine=/^\s*(?:[-*+]|\d+\.)\s+\S/gm;
const housekeeping=/(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;
// schedule 是一次性/定时唤醒挂起工具，调用后模型会停顿等待触发，不等同于“正在继续执行新本地工作”。
const waitOnlyTools=/(?:^|[._:/\s-])(?:schedule|t3_background_wait)$/i;
const workTypes=new Set(['command_execution','file_change','file_search','web_search','dynamic_tool']);

function asEntry(item:Json,messages:ReadonlyMap<string,ChatMessage>,deferFinal:(item:Json)=>boolean):Entry|undefined {
  const message=typeof item.messageId==='string'?messages.get(item.messageId):undefined;
  if(item.type==='assistant_message'){
    if(message?.role!=='assistant')return;
    const deferred=deferFinal(item);
    return {kind:'answer',id:message.id,text:message.text.trim(),phase:item.phase,async:item.delivery==='async',
      deferFinal:deferred,provisionalFinal:item.phase==='final_answer'&&deferred};
  }
  if(item.type==='user_message'){
    if(message?.role==='user'&&(item.inputIntent==='steer'||item.inputIntent==='promoted_queued_to_steer'))return {kind:'steer'};
    return;
  }
  if(item.type==='reasoning')return {kind:'reasoning'};
  if(item.type==='user_input_request'&&item.questionAnswer)return {kind:'answered'};
  if(pauses.has(String(item.type)))return {kind:'pause'};
  const tool=item.type==='dynamic_tool'&&typeof item.toolName==='string'?item.toolName:undefined;
  return {kind:'work',tool,continuesWork:workTypes.has(String(item.type))&&!housekeeping.test(tool??'')&&!waitOnlyTools.test(tool??'')};
}

function shortNarration(text:string):boolean{
  return text.length<320&&!text.includes('\n\n')&&!richText.test(text)&&!text.match(listLine)&&
    (interimNarration.test(text)||zhInterimNarration.test(text));
}

// 识别停顿期具备实质信息量的阶段汇报（排除短过程过渡句与纯过程旁白），用于决定是否直发独立卡片。
export function isSubstantiveUpdate(raw:string):boolean{
  const text=raw.trim();
  if(!text||shortNarration(text))return false;
  if(richText.test(text))return true;
  if((text.match(listLine)?.length??0)>=2)return true;
  if(text.includes('\n\n')&&text.length>=60)return true;
  return text.length>=120;
}

function priorAnswer(entries:Entry[],index:number,skip:(entry:Entry)=>boolean){
  for(let i=index-1;i>=0;i--){
    const entry=entries[i]!;
    if(entry.kind==='reasoning'||skip(entry))continue;
    return entry.kind==='answer'?entry:undefined;
  }
}

// Preserve public answers at steering boundaries, direct answers before a
// question, and substantive replies followed only by a short sign-off. The
// remaining narration belongs in the run's expandable progress.
export function replyPlacements(
  orderedItems:Iterable<Json>,messages:ReadonlyMap<string,ChatMessage>,runs:Json[],
  deferFinal:(item:Json)=>boolean=()=>false,
):Map<string,Placement>{
  const settled=new Set(runs.filter(run=>settledStatuses.has(String(run.status))).map(run=>String(run.id)));
  const active=new Set(runs.filter(run=>!settled.has(String(run.id))).map(run=>String(run.id)));
  const groups=new Map<string,Entry[]>();
  for(const item of orderedItems){
    if(typeof item.runId!=='string'||!item.runId)continue;
    const entry=asEntry(item,messages,deferFinal);
    if(!entry)continue;
    const prior=groups.get(item.runId);
    if(prior)prior.push(entry);
    else groups.set(item.runId,[entry]);
  }

  const result=new Map<string,Placement>();
  for(const [runId,entries] of groups){
    const visible=new Set<string>();
    const boundaryAnswers=new Set<string>();
    const last=entries.findLastIndex(entry=>entry.kind==='answer'&&!entry.async&&entry.phase!=='commentary');
    const lastSteer=entries.findLastIndex(entry=>entry.kind==='steer');
    const lastWork=entries.findLastIndex(entry=>entry.kind==='work'&&entry.continuesWork);
    for(const [index,entry] of entries.entries()){
      if(entry.kind!=='steer'&&entry.kind!=='answered')continue;
      let crossedPause=false;
      const candidate=priorAnswer(entries,index,skipped=>{
        if(skipped.kind==='answer')return skipped.async;
        const interactive=skipped.kind==='pause'||skipped.kind==='answered'||
          (skipped.kind==='work'&&/(?:^|[._:/-])(?:askuserquestion|ask_question|request_secret)$/i.test(skipped.tool??''));
        crossedPause||=interactive;
        return interactive;
      });
      if(candidate&&candidate.phase!=='commentary'&&
          (entry.kind==='answered'||crossedPause||candidate.phase==='final_answer'||
            candidate.text.length>=120&&!shortNarration(candidate.text))){
        boundaryAnswers.add(candidate.id);
      }
    }
    const terminal=entries[last];
    if(settled.has(runId)&&terminal?.kind==='answer'&&
      (!terminal.provisionalFinal||last>Math.max(lastWork,lastSteer))){
      visible.add(terminal.id);
      if(terminal.text.length<=260&&!richText.test(terminal.text)&&(terminal.text.match(listLine)?.length??0)<2){
        let toolCount=0;
        const prior=priorAnswer(entries,last,entry=>entry.kind==='answer'?entry.async||entry.text.length<180:
          entry.kind==='work'&&housekeeping.test(entry.tool??'')&&++toolCount<=4);
        if(prior&&(prior.phase===undefined||prior.provisionalFinal)&&prior.text.length>=terminal.text.length*1.5&&!shortNarration(prior.text)){
          visible.add(prior.id);
        }
      }
    }

    for(const [index,entry] of entries.entries()){
      if(entry.kind!=='answer')continue;
      if(entry.async||entry.phase==='final_answer'&&!entry.provisionalFinal||visible.has(entry.id)){
        result.set(entry.id,'answer');
      }else if(boundaryAnswers.has(entry.id)){
        result.set(entry.id,'boundary-answer');
      }else if(entry.phase==='commentary'||settled.has(runId)||index<last||index<lastSteer||
        (entry.provisionalFinal||(entry.deferFinal&&entry.phase===undefined))&&index<lastWork){
        result.set(entry.id,'progress');
      }else if(active.has(runId)){
        result.set(entry.id,'pending');
      }
    }
  }
  return result;
}
