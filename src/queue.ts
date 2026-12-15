import { card, errorCode } from './cards.js';
import type { Binding, Store } from './store.js';
import type { FeishuPort, Incoming, QueueAction, QueueRun, ThreadSnapshot } from './types.js';

export const queueCardKey = (threadId: string, messageId: string) => `queue:${threadId}:${messageId}`;
interface QueueCardReceipt {
  key: string;
  firstRunId: string;
}
interface ReactionReceipt {
  emoji?: string; id?: string; changing?: true; pendingEmoji?: string; retryReadAt?: number;
}

export function queueActions(snapshot: ThreadSnapshot, run: QueueRun, origin: Incoming):
    {label: string; action: QueueAction}[] {
  if (run.status !== 'queued' || run.steerPending) return [];
  const result: {label: string; action: QueueAction}[] = [{label:'移除',action:{kind:'cancel'}}];
  if (run.held && !snapshot.activeRunId) {
    result.unshift({label:'继续执行',action:{kind:'start'}});
  } else if (!run.held && !run.freshContext && snapshot.steerTargetRunId && !origin.text.trimStart().startsWith('/')) {
    result.unshift({label:'追加引导',action:{kind:'steer',targetRunId:snapshot.steerTargetRunId}});
  }
  return result;
}

export class QueueFeedback {
  private readonly reactions = new Map<string,{messageId: string; emoji: string}>();

  constructor(private store: Store, private feishu: FeishuPort, private log: (event: string, detail: Record<string,unknown>) => void) {}

  origin(binding: Binding, messageId: string): (Incoming & {receivedAt: string}) | undefined {
    const row = this.store.db.prepare(`SELECT i.payload,i.created_at FROM origins o JOIN inbox i ON o.inbox_id=i.id
      WHERE o.message_id=? AND i.thread_id=? AND i.state='done'`).get(messageId,binding.thread_id);
    if(!row)return;
    const incoming = JSON.parse(String(row.payload)) as Incoming;
    if (incoming.chatId === binding.chat_id && incoming.senderType !== 'bot' && /^om_[\w-]+$/.test(incoming.id)) {
      return {...incoming,receivedAt:String(row.created_at)};
    }
  }

  private receiptKey(threadId: string, messageId: string): string {
    return 'queueCard:'+queueCardKey(threadId,messageId);
  }

  private savedReceipt(threadId: string, messageId: string): QueueCardReceipt | undefined {
    const saved=this.store.meta(this.receiptKey(threadId,messageId));
    return saved?JSON.parse(saved) as QueueCardReceipt:undefined;
  }

  private cardReceipt(threadId: string, run: QueueRun): QueueCardReceipt {
    const saved=this.savedReceipt(threadId,run.userMessageId);
    if(saved)return saved;
    // Retain the existing card of a queued run created by versions keyed by run ID.
    const legacy=queueCardKey(threadId,run.id);
    const legacyExists=this.store.hasOutbox(legacy);
    return {key:legacyExists?legacy:queueCardKey(threadId,run.userMessageId),firstRunId:run.id};
  }

  deliveredCardId(threadId: string, run: QueueRun): string | undefined {
    return this.store.deliveredId(this.cardReceipt(threadId,run).key);
  }

  missingRunIds(binding: Binding, snapshot: ThreadSnapshot): string[] {
    // The desired card payload identifies the current action even after a requeue
    // changes its run ID. Closed cards no longer carry a cancel token.
    const prefix = `queue:${binding.thread_id}:`;
    const prefixEnd = `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
    const pending = this.store.db.prepare(`SELECT DISTINCT a.request_id AS run_id
      FROM outbox o JOIN json_tree(json_extract(o.payload,'$.content')) token
      JOIN actions a ON a.token=token.value
      WHERE o.chat_id=? AND o.key>=? AND o.key<? AND token.key='token'
        AND a.thread_id=? AND a.chat_id=o.chat_id AND json_extract(a.payload,'$.queue.kind')='cancel'`)
      .all(binding.chat_id,prefix,prefixEnd,binding.thread_id);
    const visible = new Set(snapshot.queueRuns?.map(run => run.id));
    return pending.map(row => String(row.run_id)).filter(id => !visible.has(id));
  }

  sync(binding: Binding, snapshot: ThreadSnapshot): void {
    const messages=new Map(snapshot.messages.map(message=>[message.id,message]));
    const directSince=this.store.meta('directReactionsSince')!;
    const current=new Map<string,QueueRun>();
    const priority=(run:QueueRun)=>{
      if(run.status==='cancelled'||run.status==='rolled_back')return 0;
      if(run.id===messages.get(run.userMessageId)?.runId)return 3;
      return run.status==='queued'?2:1;
    };
    for(const run of snapshot.queueRuns??[]){
      const previous=current.get(run.userMessageId);
      if(!previous||priority(run)>=priority(previous))current.set(run.userMessageId,run);
    }
    const steers=new Map((snapshot.promotedSteers??[]).map(steer=>[steer.userMessageId,steer]));
    for(const userMessageId of new Set([...current.keys(),...steers.keys()])){
      const run=current.get(userMessageId);
      const steer=(!run||run.status==='cancelled')?steers.get(userMessageId):undefined;
      const origin=this.origin(binding,userMessageId);
      if(!origin)continue;
      const reactionKey=`queueReaction:${origin.id}`, priorReaction=this.reaction(reactionKey);
      const receipt=run?this.cardReceipt(binding.thread_id,run):this.savedReceipt(binding.thread_id,userMessageId);
      const existingCard=Boolean(receipt&&this.store.hasOutbox(receipt.key));
      // 已有卡片仍原地更新以移除旧按钮、落到终态；没有卡片时，仅剩 Emoji 表达状态的
      // 无按钮排队项（如 steerPending）不再新建纯状态卡。
      const queueCard=Boolean(receipt&&(existingCard||run&&run.status==='queued'&&
        (queueActions(snapshot,run,origin).length>0||run.held)));
      // T3 can start or finish a turn before a poll ever sees it queued.
      // Still acknowledge the original message, without creating a queue card.
      if(!queueCard&&!priorReaction&&origin.receivedAt<directSince)continue;
      const message=messages.get(userMessageId);
      let title:string,detail:string,emoji:string;
      if(steer){
        // T3 can consume the queued run before the next snapshot. The promoted
        // user item still points at the turn that actually received the message.
        const outcome=snapshot.queueRuns?.find(value=>value.id===steer.runId)?.status;
        if(steer.status==='completed'){
          title='已追加引导';
          detail=({completed:'已完成',failed:'当前轮执行失败',interrupted:'当前轮已中断'} as Record<string,string>)[outcome??'']??'消息已加入执行轮次';
          emoji=this.executionReaction(snapshot,binding.thread_id,steer.runId);
        }else if(steer.status==='cancelled'||steer.status==='failed'){
          title='追加引导未送达';detail='';emoji='';
        }else{
          title='正在追加引导';detail='消息已提交给 T3';emoji='OneSecond';
        }
      }else if(run?.status==='queued'){
        title=run.steerPending?'正在追加引导':run.held?'队列已暂停':'已排队';
        detail=run.steerPending?'消息已提交给 T3。':run.position>0?`队列第 ${run.position} 条`:'';
        if(run.id!==receipt?.firstRunId&&!run.steerPending)detail=['原消息已重新排队',detail].filter(Boolean).join(' · ');
        emoji='OneSecond';
      }else if(run?.status==='cancelled'&&message?.runId&&message.runId!==run.id){
        title='已追加引导';detail='消息已加入执行轮次';
        emoji=this.executionReaction(snapshot,binding.thread_id,message.runId);
      }else if(run){
        title=({completed:'已完成',failed:'执行失败',interrupted:'任务中断',cancelled:'已移除',rolled_back:'已移除'} as Record<string,string>)[run.status]??'已进入会话';
        detail='';
        emoji=this.executionReaction(snapshot,binding.thread_id,run.id);
      }else continue;
      if(queueCard&&receipt){
        const buttons=run&&!steer?queueActions(snapshot,run,origin).map(({label,action})=>({
          label,token:this.store.action(binding.thread_id,binding.chat_id,run.id,{queue:action}),
        })):[];
        const target={chatId:binding.chat_id,rootId:binding.root_id||origin.rootId};
        this.store.stage(receipt.key,target,card(title,detail,buttons,undefined,{statusOnly:true}));
        const receiptKey=this.receiptKey(binding.thread_id,userMessageId);
        if(!this.store.meta(receiptKey))this.store.setMeta(receiptKey,JSON.stringify(receipt));
      }
      if(priorReaction?.changing ? (priorReaction.retryReadAt??0)<=Date.now() : (priorReaction?.emoji??'')!==emoji){
        this.reactions.set(reactionKey,{messageId:origin.id,emoji});
      }
      else this.reactions.delete(reactionKey);
    }
  }

  hasPendingReactions(): boolean {
    return this.reactions.size > 0;
  }

  private executionReaction(snapshot: ThreadSnapshot, threadId: string, runId: string): string {
    const status=snapshot.queueRuns?.find(run=>run.id===runId)?.status;
    if(status==='failed')return 'CrossMark';
    if(status==='interrupted'||status==='cancelled'||status==='rolled_back')return '';
    if(status!=='completed')return 'OnIt';
    // 仅当该轮次存在需要投递正文卡片的可见 assistant 回复且尚未投递时保持 OnIt；
    // 对 /compact 等无正文回复的完成轮次，或正文卡片均已投递的轮次，直接切为 CheckMark。
    const visibleReplies=snapshot.messages.filter(message=>
      message.role==='assistant'&&message.runId===runId&&message.replyPlacement!=='progress');
    const hasUndeliveredReply=visibleReplies.some(message=>
      !message.complete||!this.store.deliveredId(`message:${threadId}:${message.id}:0`));
    return hasUndeliveredReply?'OnIt':'CheckMark';
  }

  private reaction(key: string): ReactionReceipt | undefined {
    const value=this.store.meta(key);
    return value?JSON.parse(value):undefined;
  }

  async flushReactions(): Promise<void> {
    const deadline=Date.now()+2000;
    for(const [key,{messageId,emoji}] of this.reactions){
      if(Date.now()>=deadline)break;
      this.reactions.delete(key);
      let previous=this.reaction(key);
      if(previous?.changing){
        this.store.setMeta(key,JSON.stringify({...previous,retryReadAt:Date.now()+30000}));
        let readFailed=false;
        try{
          const candidates=new Set([previous.pendingEmoji??'OneSecond',previous.emoji]);
          let found:ReactionReceipt|undefined;
          for(const candidate of candidates){
            if(!candidate)continue;
            const id=await this.feishu.findReaction(messageId,candidate);
            if(id){found={emoji:candidate,id};break;}
          }
          previous=found??{emoji:''};
          this.store.setMeta(key,JSON.stringify(previous));
        }catch(error){
          readFailed=true;
          this.log('reaction.read-deferred',{kind:errorCode(error)});
        }
        if(readFailed||previous.changing)continue;
      }
      if((previous?.emoji??'')===emoji)continue;
      // A crash or ambiguous Feishu write must not resend the same reaction.
      this.store.setMeta(key,JSON.stringify({...previous,changing:true,pendingEmoji:emoji,retryReadAt:Date.now()+5000}));
      try{
        if(previous?.id)await this.feishu.deleteReaction(messageId,previous.id);
        const id=emoji?await this.feishu.addReaction(messageId,emoji):undefined;
        this.store.setMeta(key,JSON.stringify({emoji,id}));
      }catch(error){this.log('reaction.deferred',{kind:errorCode(error)});}
    }
  }
}
