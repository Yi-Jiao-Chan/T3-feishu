import { Store, stableId } from './store.js';
import { card, errorFields, splitText } from './cards.js';
import { planCot, closeCotSegment, nextCotSegment, type CotState } from './cot.js';
import { CotRejectedError, FeishuRateLimitError, RetryableCotError, type CotDocument, type CotItem, type CotMessage, type FeishuPort, type Target } from './types.js';

const ORIGIN_WAIT_MS=30_000;

interface Stream {
  key: string; thread_id: string; run_id: string; chat_id: string; root_id: string;
  origin_id: string; document: string; confirmed: string | null; state: string;
  message_id: string | null; cot_id: string | null; created_at: string;
  retry_at: number; attempts: number;
}

interface CotItemRow { item_id: string; position: number; payload: string; hash: string }

// Native CoT has no documented idempotency/readback cursor. Unknown mutations
// remain quarantined; only a confirmed initial rejection permits card fallback.
export class CotDelivery {
  // 缓存已关闭且未发生变化的 CoT 签名，避免每次同步活跃会话时重复从 SQLite
  // 读出几百 KB 的历史 document 做 JSON.parse/stringify。
  private readonly closedCache = new Map<string, { sig: string; messageIds: string[] }>();
  constructor(private store: Store, private feishu: FeishuPort, private log: (event: string, fields?: Record<string, unknown>) => void) {}

  private closedSignature(doc: CotDocument, target: Target): string {
    return JSON.stringify([
      target.chatId, target.rootId ?? '', doc.status, doc.steerMessageId ?? '',
      doc.items.length, doc.items.map(item => [item.id, item.detailOmitted ? 1 : 0]),
    ]);
  }

  private rememberClosed(key: string, sig: string, messageIds: string[]): void {
    if (this.closedCache.size >= 2000) this.closedCache.delete(this.closedCache.keys().next().value!);
    this.closedCache.set(key, { sig, messageIds });
  }

  private get(key: string): Stream | undefined {
    return this.store.db.prepare('SELECT * FROM cot_streams WHERE key=?').get(key) as unknown as Stream | undefined;
  }

  // cot_streams.document only stores lightweight metadata; item bodies live in
  // cot_items so an incremental delta never re-serializes hundreds of KB.
  private loadDocument(row: Stream): CotDocument {
    const meta=JSON.parse(row.document) as CotDocument;
    const rows=this.store.db.prepare('SELECT payload FROM cot_items WHERE stream_key=? ORDER BY position').all(row.key);
    const items=rows.map(entry=>JSON.parse(String(entry.payload)) as CotItem);
    if(items.length||!meta.items.length)return {...meta,items};
    // Legacy rows from before the split keep their items inline. Migrate them
    // once inside a transaction, then slim the stored document.
    this.store.transaction(()=>{
      const insert=this.store.db.prepare('INSERT INTO cot_items(stream_key,item_id,position,payload,hash) VALUES(?,?,?,?,?)');
      meta.items.forEach((item,position)=>{const payload=JSON.stringify(item);insert.run(row.key,item.id,position,payload,stableId(payload));});
      this.store.db.prepare('UPDATE cot_streams SET document=? WHERE key=?').run(JSON.stringify({...meta,items:[]}),row.key);
    });
    return meta;
  }

  // Computes the cot_items rows an incremental write must touch: brand-new
  // items, moved positions, or changed payloads.
  private diffItems(streamKey: string, items: CotItem[]): CotItemRow[] {
    const current=new Map(this.store.db.prepare('SELECT item_id,position,hash FROM cot_items WHERE stream_key=?').all(streamKey)
      .map(entry=>[String(entry.item_id),{position:Number(entry.position),hash:String(entry.hash)}]));
    return items.map((item,position)=>{
      const payload=JSON.stringify(item),hash=stableId(payload),prior=current.get(item.id);
      return !prior||prior.position!==position||prior.hash!==hash?{item_id:item.id,position,payload,hash}:undefined;
    }).filter((entry):entry is CotItemRow=>Boolean(entry));
  }

  private applyItems(streamKey: string, entries: CotItemRow[]): void {
    const upsert=this.store.db.prepare(`INSERT INTO cot_items(stream_key,item_id,position,payload,hash) VALUES(?,?,?,?,?)
      ON CONFLICT(stream_key, item_id) DO UPDATE SET position=excluded.position, payload=excluded.payload, hash=excluded.hash`);
    for(const entry of entries)upsert.run(streamKey,entry.item_id,entry.position,entry.payload,entry.hash);
  }

  private pruneRemovedItems(streamKey: string, items: CotItem[]): number {
    const keep=new Set(items.map(item=>item.id));
    const current=this.store.db.prepare('SELECT item_id FROM cot_items WHERE stream_key=?').all(streamKey);
    let removed=0;
    const del=this.store.db.prepare('DELETE FROM cot_items WHERE stream_key=? AND item_id=?');
    for(const entry of current){
      const id=String(entry.item_id);
      if(!keep.has(id)){del.run(streamKey,id);removed++;}
    }
    return removed;
  }

  hasRun(threadId: string, runId: string): boolean {
    return Boolean(this.store.db.prepare('SELECT 1 FROM cot_streams WHERE key=?').get(stableId('cot',threadId,runId)));
  }

  progressMessageIds(threadId: string, runId: string): Set<string> {
    const stream=this.get(stableId('cot',threadId,runId));
    return new Set(stream?this.loadDocument(stream).items.flatMap(item=>item.messageId??[]):[]);
  }

  stage(doc: CotDocument, target: Target): {key: string; messageIds: string[]} | undefined {
    const key=stableId('cot',doc.threadId,doc.runId);
    const sig=doc.status!=='inProgress'?this.closedSignature(doc,target):undefined;
    if(sig!==undefined){
      const cached=this.closedCache.get(key);
      if(cached?.sig===sig)return {key,messageIds:cached.messageIds};
    }
    const previous=this.get(key);
    if(!previous&&doc.status!=='inProgress'&&doc.createdAt<this.store.meta('nativeCotSince')!)return;
    // 从未建过流且无任何可见步骤的中断轮次（如刚排队就被取消/转 steer），不再凭空发一条「任务中断」空 CoT。
    if(!previous&&doc.status==='interrupted'&&doc.items.length===0)return;
    const staged = (document: CotDocument) => ({key, messageIds: document.items.flatMap(item => item.messageId ?? [])});
    if(previous){
      if(previous.chat_id!==target.chatId||previous.root_id!==(target.rootId??'')){
        if(previous.cot_id||previous.message_id||previous.state==='fallback'){
          // The thread was rebound to another group or topic after this stream
          // was already delivered there. Freeze the stream where it lives
          // instead of failing the whole thread sync forever; later runs open
          // fresh streams at the new target.
          return staged(this.loadDocument(previous));
        }
        // Nothing was delivered yet, so redirect the pending stream.
        this.store.db.prepare('UPDATE cot_streams SET chat_id=?,root_id=? WHERE key=?')
          .run(target.chatId,target.rootId??'',key);
      }
      const old=this.loadDocument(previous);
      const items=new Map(old.items.map(item=>[item.id,item]));
      const confirmed=previous.confirmed?JSON.parse(previous.confirmed) as CotState:undefined;
      const mergeItems = (): CotItem[] => {
        const fresh = doc.items.map(item => {
          const prior = items.get(item.id);
          return item.detailOmitted && prior && !prior.detailOmitted ? prior : item;
        });
        const present = new Set(fresh.map(item => item.id));
        // 尚未发往飞书且已从本轮 doc 移除的消息项（如刚暂存就晋升为卡片）直接剔除，
        // 避免 CoT 与卡片双份重复；其余缺失旧项按原前驱锚点保序插回，不再粗暴前置到 pos=0。
        const keptMissing = old.items.filter(item =>
          !present.has(item.id) && (!item.messageId || Boolean(confirmed?.items['item:' + item.id])),
        );
        if (!keptMissing.length) return fresh;
        const result = [...fresh];
        const oldIndex = new Map(old.items.map((item, idx) => [item.id, idx]));
        const inserted = new Set(present);
        let headOffset = 0;
        for (const missing of keptMissing) {
          const pos = oldIndex.get(missing.id) ?? 0;
          let anchorId: string | undefined;
          for (let i = pos - 1; i >= 0; i--) {
            const candidateId = old.items[i]!.id;
            if (inserted.has(candidateId)) { anchorId = candidateId; break; }
          }
          if (anchorId) {
            const idx = result.findIndex(item => item.id === anchorId);
            if (idx >= 0) { result.splice(idx + 1, 0, missing); inserted.add(missing.id); continue; }
          }
          result.splice(headOffset++, 0, missing);
          inserted.add(missing.id);
        }
        return result;
      };
      if(confirmed?.finished && ['ready','active','closed'].includes(previous.state)){
        // A confirmed terminal event freezes this segment, including during completion.
        if(previous.state!=='closed')return staged(old);
        const recovered=doc.items.some(item=>items.get(item.id)?.detailOmitted && !item.detailOmitted);
        const added=doc.items.some(item=>!items.has(item.id));
        if(!recovered&&!added&&doc.status!=='inProgress'){
          const result=staged(old);
          if(sig!==undefined)this.rememberClosed(key,sig,result.messageIds);
          return result;
        }
        this.closedCache.delete(key);
        const merged={...doc,items:mergeItems()};
        const next=nextCotSegment(merged,confirmed,true);
        next.lastSteerMessageId=merged.steerMessageId;
        this.store.transaction(()=>{
          this.pruneRemovedItems(key,merged.items);
          this.applyItems(key,this.diffItems(key,merged.items));
          this.store.db.prepare("UPDATE cot_streams SET state='ready',document=?,confirmed=?,message_id=NULL,cot_id=NULL,origin_id='' WHERE key=?")
            .run(JSON.stringify({...merged,items:[]}),JSON.stringify(next),key);
        });
        return staged(merged);
      }
      doc={...doc,items:mergeItems()};
    }
    // Metadata and item bodies go to their tables in one transaction; an
    // unchanged document no longer masks item deltas, so the wake-up condition
    // also considers whether any cot_items row was touched.
    const pending=this.diffItems(key,doc.items);
    this.store.transaction(()=>{
      this.pruneRemovedItems(key,doc.items);
      this.applyItems(key,pending);
      this.store.db.prepare(`INSERT INTO cot_streams(key,thread_id,run_id,chat_id,root_id,document,created_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET document=excluded.document,
        state=CASE WHEN cot_streams.state='active' AND (cot_streams.document<>excluded.document OR ?<>0) THEN 'ready' ELSE cot_streams.state END`)
        .run(key,doc.threadId,doc.runId,target.chatId,target.rootId??'',JSON.stringify({...doc,items:[]}),new Date().toISOString(),pending.length?1:0);
    });
    if(previous?.state==='fallback')this.fallback(this.get(key)!);
    return staged(doc);
  }

  private fallback(row: Stream): void {
    const doc=this.loadDocument(row);
    const body=doc.items.map(item=>item.kind==='reasoning'?item.text??'':[
      `${item.title??'工具'} · ${item.status??'unknown'}`,
      item.input?'执行内容：\n'+item.input:'',item.output?'结果：\n'+item.output:'',
      item.exitCode!==undefined?'退出码：'+item.exitCode:'',
    ].filter(Boolean).join('\n\n')).join('\n\n')||'本轮暂无可见步骤。';
    for(const [index,text] of splitText(body).entries())this.store.stage(`cot-fallback:${row.key}:${index}`,{chatId:row.chat_id,rootId:row.root_id||undefined},card('执行进度',text,[],undefined,{complete:doc.status!=='inProgress'}));
  }

  private origin(row:Stream,doc:CotDocument):{id?:string;pending?:true}{
    if(row.origin_id)return {id:row.origin_id};
    // 无论群级绑定还是话题绑定，只要该轮最新用户输入在同目标 outbox 中排队镜像，
    // 都先等待用户消息卡片落地再开 CoT；话题绑定受飞书 reply_in_thread 限制最终仍锚定到 root_id。
    for(const messageId of [doc.steerMessageId,doc.userMessageId,doc.handoffMessageId]){
      if(!messageId)continue;
      const source=this.store.db.prepare("SELECT i.payload FROM origins o JOIN inbox i ON o.inbox_id=i.id WHERE o.message_id=? AND i.kind='message'").get(messageId);
      if(source){
        const incoming=JSON.parse(String(source.payload));
        if(incoming.chatId===row.chat_id&&typeof incoming.id==='string'&&/^om_[\w-]+$/.test(incoming.id))return {id:row.root_id||incoming.id};
      }
      const mirror=this.store.db.prepare('SELECT chat_id,root_id,message_id,state,created_at FROM outbox WHERE key=?')
        .get(`message:${row.thread_id}:${messageId}:0`);
      if(mirror?.chat_id!==row.chat_id||mirror.root_id!==row.root_id)continue;
      if(typeof mirror.message_id==='string')return {id:row.root_id||mirror.message_id};
      if(['pending','unknown','sending'].includes(String(mirror.state))&&
          Date.now()-Date.parse(String(mirror.created_at))<ORIGIN_WAIT_MS)return {pending:true};
    }
    return row.root_id?{id:row.root_id}:{};
  }

  async flush(): Promise<void> {
    const rows=this.store.db.prepare("SELECT key FROM cot_streams WHERE state='ready' AND retry_at<=? ORDER BY created_at LIMIT 64").all(Date.now());
    let budget=24;
    for(const entry of rows){
      for(let step=0;step<6&&budget>0;step++){
        const row=this.get(String(entry.key));if(!row||row.state!=='ready')break;
        const doc=this.loadDocument(row);
        const state=row.confirmed?JSON.parse(row.confirmed) as CotState:undefined;
        let phase:string,pending:unknown,after:CotState|undefined=state;
        let origin: string | undefined;
        let perform:()=>Promise<CotMessage|void>;
        if(!row.cot_id){
          const source=this.origin(row,doc);
          if(source.pending)break;
          origin=source.id;
          // T3 can resume a run with a hidden server input. A missing origin
          // must not hold its final reply in the outbox indefinitely.
          if(!origin&&doc.userMessageId&&doc.status!=='inProgress'&&
              !this.store.db.prepare("SELECT 1 FROM outbox WHERE cot_key=? AND state IN ('pending','unknown') LIMIT 1").get(row.key)){
            if(Date.now()-Date.parse(row.created_at)>15*60_000){
              this.store.db.prepare("UPDATE cot_streams SET state='closed' WHERE key=?").run(row.key);
            }
            break;
          }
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
            // A steer input on a live run closes the current segment first;
            // the next one opens bound to the new steer message.
            const steerClose=state?.started&&!state.finished&&!state.segmentFinished&&!state.closingSegment&&
              !!doc.steerMessageId&&doc.steerMessageId!==state.lastSteerMessageId;
            batch=state?.closingSegment||steerClose?closeCotSegment(doc,state,Date.now()):planCot(doc,state,Date.now());
            if(batch.rollover&&!batch.events.length)batch=closeCotSegment(doc,batch.state,Date.now());
          }catch(error){
            this.store.db.prepare("UPDATE cot_streams SET state='rejected' WHERE key=?").run(row.key);
            this.log('cot.planner-rejected',{streamKey:row.key,...errorFields(error)});
            break;
          }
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
            this.store.db.prepare("UPDATE cot_streams SET state='ready',message_id=?,cot_id=?,origin_id=?,attempts=0,retry_at=0 WHERE key=?")
              .run(result.messageId,result.cotId,origin??'',row.key);
          }else if(phase==='complete'&&state?.segmentFinished&&!state.finished){
            const next=nextCotSegment(doc,state);
            next.lastSteerMessageId=doc.steerMessageId;
            // Clear the stored origin so the next segment re-resolves it —
            // potentially the fresh steer message instead of the old input.
            this.store.db.prepare("UPDATE cot_streams SET state='ready',confirmed=?,message_id=NULL,cot_id=NULL,origin_id='',attempts=0,retry_at=0 WHERE key=?")
              .run(JSON.stringify(next),row.key);
          }else{
            this.store.db.prepare('UPDATE cot_streams SET state=?,confirmed=?,attempts=0,retry_at=0 WHERE key=?')
              .run(phase==='complete'?'closed':'ready',JSON.stringify(after),row.key);
          }
        }catch(error){
          if(error instanceof FeishuRateLimitError || error instanceof RetryableCotError){
            const attempts=(row.attempts??0)+1;
            if(attempts<=8){
              const delay=Math.min(300_000,5_000*(1<<Math.min(attempts-1,6)));
              this.store.db.prepare("UPDATE cot_streams SET state='ready',attempts=?,retry_at=? WHERE key=?")
                .run(attempts,Date.now()+delay,row.key);
              this.log('cot.deferred',{streamKey:row.key,attempts,delayMs:delay,...errorFields(error)});
              break;
            }
          }
          const rejected=error instanceof CotRejectedError;
          const fallback=rejected&&phase==='create'&&!state?.started&&!(state?.segment);
          this.store.db.prepare('UPDATE cot_streams SET state=? WHERE key=?').run(fallback?'fallback':rejected?'rejected':'unknown',row.key);
          if(fallback)this.fallback(this.get(row.key)!);
          this.log(fallback?'cot.card-fallback':rejected?'cot.rejected':'cot.unknown',errorFields(error));
          break;
        }
      }
    }
  }
}
