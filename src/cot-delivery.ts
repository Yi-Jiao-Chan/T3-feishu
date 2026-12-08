import { Store, stableId } from './store.js';
import { card, splitText } from './cards.js';
import { planCot, closeCotSegment, nextCotSegment, type CotState } from './cot.js';
import { CotRejectedError, type CotDocument, type CotMessage, type FeishuPort, type Target } from './types.js';

interface Stream {
  key: string; thread_id: string; run_id: string; chat_id: string; root_id: string;
  origin_id: string; document: string; confirmed: string | null; state: string;
  message_id: string | null; cot_id: string | null;
}

// Native CoT has no documented idempotency/readback cursor. Unknown mutations
// remain quarantined; only a confirmed initial rejection permits card fallback.
export class CotDelivery {
  constructor(private store: Store, private feishu: FeishuPort, private log: (event: string) => void) {}

  private get(key: string): Stream | undefined {
    return this.store.db.prepare('SELECT * FROM cot_streams WHERE key=?').get(key) as unknown as Stream | undefined;
  }

  stage(doc: CotDocument, target: Target): {key: string; messageIds: string[]} | undefined {
    const key=stableId('cot',doc.threadId,doc.runId),previous=this.get(key);
    if(!previous&&doc.status!=='inProgress'&&doc.createdAt<this.store.meta('nativeCotSince')!)return;
    const staged = (document: CotDocument) => ({key, messageIds: document.items.flatMap(item => item.messageId ?? [])});
    if(previous){
      if(previous.chat_id!==target.chatId||previous.root_id!==(target.rootId??''))throw new Error('Native CoT target changed');
      const old=JSON.parse(previous.document) as CotDocument;
      const items=new Map(old.items.map(item=>[item.id,item]));
      const confirmed=previous.confirmed?JSON.parse(previous.confirmed) as CotState:undefined;
      if(confirmed?.finished && ['ready','active','closed'].includes(previous.state)){
        // A confirmed terminal event freezes this segment, including during completion.
        if(previous.state!=='closed')return staged(old);
        const recovered=doc.items.filter(item=>items.get(item.id)?.detailOmitted && !item.detailOmitted);
        if(!recovered.length)return staged(old);
        for(const item of recovered)items.set(item.id,item);
        const revised={...old,items:[...items.values()]};
        const next=nextCotSegment(revised,confirmed,true);
        this.store.db.prepare("UPDATE cot_streams SET state='ready',document=?,confirmed=?,message_id=NULL,cot_id=NULL WHERE key=?")
          .run(JSON.stringify(revised),JSON.stringify(next),key);
        return staged(revised);
      }
      for(const item of doc.items){
        // A temporary source failure must not replace a previously loaded full body.
        if(item.detailOmitted && items.has(item.id) && !items.get(item.id)?.detailOmitted) continue;
        items.set(item.id,item);
      }
      doc={...doc,items:[...items.values()].sort((a,b)=>a.timestamp-b.timestamp)};
    }
    const raw=JSON.stringify(doc);
    this.store.db.prepare(`INSERT INTO cot_streams(key,thread_id,run_id,chat_id,root_id,document,created_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET document=excluded.document,
      state=CASE WHEN cot_streams.document<>excluded.document AND cot_streams.state='active' THEN 'ready' ELSE cot_streams.state END`)
      .run(key,doc.threadId,doc.runId,target.chatId,target.rootId??'',raw,new Date().toISOString());
    if(previous?.state==='fallback')this.fallback(this.get(key)!);
    return staged(doc);
  }

  private fallback(row: Stream): void {
    const doc=JSON.parse(row.document) as CotDocument;
    const body=doc.items.map(item=>item.kind==='reasoning'?item.text??'':[
      `${item.title??'工具'} · ${item.status??'unknown'}`,
      item.input?'执行内容：\n'+item.input:'',item.output?'结果：\n'+item.output:'',
      item.exitCode!==undefined?'退出码：'+item.exitCode:'',
    ].filter(Boolean).join('\n\n')).join('\n\n')||'本轮暂无可见步骤。';
    for(const [index,text] of splitText(body).entries())this.store.stage(`cot-fallback:${row.key}:${index}`,{chatId:row.chat_id,rootId:row.root_id||undefined},card('执行进度',text,[],undefined,{complete:doc.status!=='inProgress'}));
  }

  private origin(row: Stream, doc: CotDocument): string | undefined {
    if(row.root_id)return row.root_id;
    if(row.origin_id)return row.origin_id;
    if(!doc.userMessageId)return;
    const source=this.store.db.prepare('SELECT i.payload FROM origins o JOIN inbox i ON o.inbox_id=i.id WHERE o.message_id=?').get(doc.userMessageId);
    if(source){const incoming=JSON.parse(String(source.payload));if(incoming.chatId===row.chat_id)return incoming.id;}
    return this.store.deliveredId(`message:${row.thread_id}:${doc.userMessageId}:0`);
  }

  async flush(): Promise<void> {
    const rows=this.store.db.prepare("SELECT key FROM cot_streams WHERE state='ready' ORDER BY created_at LIMIT 8").all();
    let budget=24;
    for(const entry of rows){
      for(let step=0;step<6&&budget>0;step++){
        const row=this.get(String(entry.key));if(!row||row.state!=='ready')break;
        const doc=JSON.parse(row.document) as CotDocument;
        const state=row.confirmed?JSON.parse(row.confirmed) as CotState:undefined;
        let phase:string,pending:unknown,after:CotState|undefined=state;
        let origin: string | undefined;
        let perform:()=>Promise<CotMessage|void>;
        if(!row.cot_id){
          origin=this.origin(row,doc);
          // Let a Mac input mirror arrive before its native CoT reply.
          if(doc.userMessageId&&!origin)break;
          const target={chatId:row.chat_id,rootId:row.root_id||undefined};
          phase='create';pending={target,origin};
          perform=()=>this.feishu.createCot(target,origin);
        }else if(state?.finished||state?.segmentFinished){
          phase='complete';const reason=state.finished&&doc.status==='failed'?'error':'done';
          pending={messageId:row.message_id,cotId:row.cot_id,reason};
          perform=()=>this.feishu.completeCot({messageId:row.message_id!,cotId:row.cot_id!},reason);
        }else{
          let batch;
          try{
            batch=state?.closingSegment?closeCotSegment(doc,state,Date.now()):planCot(doc,state,Date.now());
            if(batch.rollover&&!batch.events.length)batch=closeCotSegment(doc,batch.state,Date.now());
          }catch{this.store.db.prepare("UPDATE cot_streams SET state='rejected' WHERE key=?").run(row.key);this.log('cot.planner-rejected');break;}
          if(!batch.events.length){this.store.db.prepare("UPDATE cot_streams SET state='active' WHERE key=?").run(row.key);break;}
          phase='append';after=batch.state;pending={messageId:row.message_id,cotId:row.cot_id,events:batch.events,after};
          perform=()=>this.feishu.appendCot({messageId:row.message_id!,cotId:row.cot_id!},batch.events);
        }
        // Freeze the intended batch and next cursor before any remote mutation.
        this.store.db.prepare("UPDATE cot_streams SET state='dispatching',phase=?,pending=? WHERE key=? AND state='ready'")
          .run(phase,JSON.stringify(pending),row.key);
        budget--;
        try{
          const result=await perform();
          if(phase==='create'){
            if(!result?.messageId||!result.cotId)throw new Error('Native CoT identity not confirmed');
            this.store.db.prepare("UPDATE cot_streams SET state='ready',message_id=?,cot_id=?,origin_id=? WHERE key=?")
              .run(result.messageId,result.cotId,origin??'',row.key);
          }else if(phase==='complete'&&state?.segmentFinished&&!state.finished){
            const next=nextCotSegment(doc,state);
            this.store.db.prepare("UPDATE cot_streams SET state='ready',confirmed=?,message_id=NULL,cot_id=NULL WHERE key=?")
              .run(JSON.stringify(next),row.key);
          }else{
            this.store.db.prepare('UPDATE cot_streams SET state=?,confirmed=? WHERE key=?')
              .run(phase==='complete'?'closed':'ready',JSON.stringify(after),row.key);
          }
        }catch(error){
          const rejected=error instanceof CotRejectedError;
          const fallback=rejected&&phase==='create'&&!state?.started&&!(state?.segment);
          this.store.db.prepare('UPDATE cot_streams SET state=? WHERE key=?').run(fallback?'fallback':rejected?'rejected':'unknown',row.key);
          if(fallback)this.fallback(this.get(row.key)!);
          this.log(fallback?'cot.card-fallback':rejected?'cot.rejected':'cot.unknown');
          break;
        }
      }
    }
  }
}
