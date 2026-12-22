import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import type { Nodes, RootContent, Table } from 'mdast';
import type { Json } from './types.js';

// Card markdown supports native tags such as <at>; user-provided text must stay text.
export const safe = (text: string): string => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
// 飞书卡片不会在行内代码（`...`）内解码 HTML 实体；按线性时间跳过成对反引号，仅对普通正文转义 < / >。
function safeOutsideCode(text: string): string {
  if (!text.includes('`')) return safe(text);
  const runs: { start: number; end: number; len: number; escapedOpen: boolean }[] = [];
  const byLen = new Map<number, number[]>();
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let backslashes = 0;
    for (let k = i - 1; k >= 0 && text[k] === '\\'; k--) backslashes++;
    let end = i + 1;
    while (end < text.length && text[end] === '`') end++;
    const idx = runs.length;
    const len = end - i;
    runs.push({ start: i, end, len, escapedOpen: backslashes % 2 === 1 });
    const list = byLen.get(len);
    if (list) list.push(idx);
    else byLen.set(len, [idx]);
    i = end;
  }
  const cursors = new Map<number, number>();
  let out = '';
  let pos = 0;
  for (let idx = 0; idx < runs.length; idx++) {
    const open = runs[idx]!;
    if (open.start < pos || open.escapedOpen) continue;
    const list = byLen.get(open.len)!;
    let cursor = cursors.get(open.len) ?? 0;
    while (cursor < list.length && list[cursor]! <= idx) cursor++;
    cursors.set(open.len, cursor);
    if (cursor >= list.length) continue;
    const close = runs[list[cursor]!]!;
    out += safe(text.slice(pos, open.start)) + text.slice(open.start, close.end);
    pos = close.end;
  }
  return pos === 0 ? safe(text) : out + safe(text.slice(pos));
}
function markdownLines(content:string):{text:string;quoted:boolean;simpleQuote?:string}[] {
  let fence:{mark:string;width:number;quoteDepth:number}|undefined;
  return content.split('\n').map(line=>{
    // 保留 Markdown 块引用前缀与围栏代码块/行内代码中的原始内容；
    // 飞书卡片不会在代码区域内解码 HTML 实体，仅对正文及围栏元信息行转义 < / >。
    const quotes=[...line.matchAll(/ {0,3}>[ \t]?/gy)].slice(0,fence?.quoteDepth);
    if(fence&&quotes.length<fence.quoteDepth)fence=undefined;
    const prefix=quotes.map(match=>match[0]).join('');
    const body=line.slice(prefix.length);
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    const wasInFence=Boolean(fence);
    const simple=quotes.length===1&&!wasInFence&&!marker&&!/^(?: {4}|\t| {0,3}(?:#|\||[-+*]\s|\d+[.)]\s|[-*_]{3,}\s*$))/.test(body)&&!body.includes('`');
    let isFenceLine=false;
    if(marker){
      const run=marker[1]!,tail=marker[2]!;
      if(fence){
        if(run[0]===fence.mark&&run.length>=fence.width&&!tail.trim()){
          fence=undefined;
          isFenceLine=true;
        }
      }else if(run[0]==='~'||!tail.includes('`')){
        fence={mark:run[0]!,width:run.length,quoteDepth:quotes.length};
        isFenceLine=true;
      }
    }
    const escapedBody=wasInFence&&!isFenceLine
      ? body
      : isFenceLine
        ? safe(body)
        : safeOutsideCode(body);
    return {text:prefix+escapedBody,quoted:quotes.length>0,simpleQuote:simple?safe(body.trimEnd()):undefined};
  });
}
export const safeMarkdown = (content:string):string => markdownLines(content).map(line=>line.text).join('\n');
export const markdown = (content: string, textSize = 'normal_v2'): Json => ({tag:'markdown',content:safeMarkdown(content),text_size:textSize,margin:'0px'});

export function markdownBody(content:string):Json[] {
  const lines=markdownLines(content);
  const parts:Json[]=[];
  const push=(text:string)=>{
    if(text.trim())parts.push({tag:'markdown',content:text,text_size:'normal_v2',margin:'0px'});
  };
  const range=(start:number,end:number)=>lines.slice(start,end).map(line=>line.text).join('\n').replace(/^\n+|\n+$/g,'');
  let start=0;
  for(let i=0;i<lines.length&&parts.length<40;i++){
    if(!lines[i]!.quoted||(i>0&&lines[i-1]!.text.trim()))continue;
    let end=i+1;
    while(lines[end]?.quoted)end++;
    const quote=lines.slice(i,end);
    if(!lines[end]?.text.trim()&&quote.every(line=>line.simpleQuote!==undefined)&&quote.some(line=>line.simpleQuote)){
      push(range(start,i));
      // Feishu collapses empty quote lines. Preserve paragraph breaks with
      // trusted markup while keeping the block in one native quote.
      let text='',paragraph=false;
      for(const {simpleQuote} of quote){
        if(!simpleQuote){paragraph=true;continue;}
        text+=(text?(paragraph?'<br><br>':'<br>'):'')+simpleQuote;
        paragraph=false;
      }
      push('> '+text);
      start=end;
    }
    i=end-1;
  }
  push(range(start,lines.length));
  return parts;
}

type Parsed = ReturnType<typeof fromMarkdown>;
const tableOptions = {extensions:[gfmTable()],mdastExtensions:[gfmTableFromMarkdown()]};
const parse = (text:string):Parsed => fromMarkdown(text,tableOptions);
const raw = (source:string,node:Nodes):string => source.slice(node.position?.start.offset,node.position?.end.offset);
const inlineSource = (source:string,nodes:Nodes[]) => nodes.length
  ? source.slice(nodes[0]!.position?.start.offset,nodes.at(-1)!.position?.end.offset)
  : '';

// The Markdown image widget expects an uploaded image key, not a URL.
const imageKey = /^img_v\d+_[\w-]+$/i;
const textLabel = (text:string):string => text.replace(/\s+/g,' ').replace(/[\\`*_\[\]~|]/g,'\\$&');
function destination(url:string):string {
  return url.replace(/[\s\x00-\x1f<>()\\\[\]]/g,character=>encodeURIComponent(character).replace(/[()]/g,c=>c==='('? '%28':'%29'));
}
function httpsImage(url:string):string|undefined {
  if(!/^https:\/\//i.test(url))return;
  try{
    const parsed=new URL(url);
    if(parsed.hostname&&!parsed.username&&!parsed.password)return destination(parsed.href);
  }catch{ /* The alt text remains usable for a malformed image URL. */ }
}

export function rewriteReferences(source:string,attachmentsOnly=false,tree?:Parsed):string {
  if(attachmentsOnly&&!source.includes('t3-context://')&&!/file:\/\//i.test(source))return source;
  const document=tree??parse(source);
  const definitions=new Map<string,string>();
  for(const node of document.children){
    if(node.type==='definition'&&!definitions.has(node.identifier))definitions.set(node.identifier,node.url);
  }
  const edits:{start:number;end:number;text:string}[]=[];
  function visit(node:Nodes,insideLink=false){
    let wrap=insideLink;
    const start=node.position?.start.offset,end=node.position?.end.offset;
    if(start!==undefined&&end!==undefined){
      if(node.type==='image'||node.type==='imageReference'){
        const url=node.type==='image'?node.url:definitions.get(node.identifier);
        if(url!==undefined&&(!attachmentsOnly||url.startsWith('t3-context://'))){
          const label=textLabel(node.alt?.trim()||'图片');
          if(node.type==='image'&&imageKey.test(url))return;
          const external=insideLink?undefined:httpsImage(url);
          edits.push({start,end,text:imageKey.test(url)?`![${label}](${url})`:external?`[${label}](${external})`:label});
          return;
        }
      }
      if(node.type==='link'||node.type==='linkReference'){
        const url=node.type==='link'?node.url:definitions.get(node.identifier);
        const local=url!==undefined&&/^(?:t3-context|file):\/\//i.test(url);
        wrap ||= !local;
        // References and definitions may land in different card elements/pages.
        if(local||(!attachmentsOnly&&node.type==='linkReference'&&url!==undefined)){
          const labelStart=node.children[0]?.position?.start.offset??start;
          const labelEnd=node.children.at(-1)?.position?.end.offset??start;
          edits.push({start,end:labelStart,text:local?'':'['});
          edits.push({start:labelEnd,end,text:local?'':`](${destination(url!)})`});
        }
      }
    }
    if('children' in node)for(const child of node.children)visit(child,wrap);
  }
  visit(document);
  if(!edits.length)return source;
  let offset=0;
  const fragments=[];
  for(const edit of edits.sort((a,b)=>a.start-b.start||a.end-b.end)){
    if(edit.start<offset)continue;
    fragments.push(source.slice(offset,edit.start),edit.text);
    offset=edit.end;
  }
  fragments.push(source.slice(offset));
  return fragments.join('');
}

type Block = { units:number; render:(start:number,end:number)=>string|Json };
const prose = (text:string):Block => ({units:1,render:()=>text});

function plainText(node:Nodes):string {
  if(node.type==='image'||node.type==='imageReference')return node.alt??'';
  if('value' in node)return node.value;
  if('children' in node)return node.children.map(plainText).join('');
  return ' ';
}

function tableBlock(source:string,node:Table):Block {
  const [header,...rows]=node.children;
  if(!header||!rows.length)return prose(raw(source,node));
  const cellText = (cell:typeof header.children[number])=>inlineSource(source,cell.children).replaceAll('\\|','|');
  const headers=header.children.map(cellText);
  const body=rows.map(row=>row.children.slice(0,headers.length).map(cellText));
  const native=headers.length<=10&&rows.length<=50&&(headers.length>=4||rows.length>5)
    && [headers,...body].every(row=>row.every(cell=>cell.length<=320&&!cell.includes('![')));
  if(!native){
    const top=source.slice(node.position?.start.offset,rows[0]!.position?.start.offset).trimEnd();
    return {units:rows.length,render:(start,end)=>[top,...rows.slice(start,end).map(row=>raw(source,row))].join('\n')};
  }
  const columns=header.children.map((cell,index)=>({
    name:`c${index}`,display_name:safe(plainText(cell))||' ',data_type:'lark_md',width:'auto',
  }));
  return {units:rows.length,render:(start,end)=>({
    tag:'table',page_size:Math.min(10,end-start),row_height:'auto',row_max_height:'300px',
    header_style:{background_style:'grey',text_align:'left',bold:true,lines:2},columns,
    rows:body.slice(start,end).map(row=>Object.fromEntries(columns.map(({name},index)=>[name,safeMarkdown(row[index]??'')]))),
  })};
}

function codeBlock(source:string,node:Extract<RootContent,{type:'code'}>):Block {
  const first=raw(source,node).split('\n',1)[0]!;
  const fence=/^ {0,3}(`{3,}|~{3,})/.exec(first);
  const lines=node.value.split('\n');
  // Indented code has no original fence. Use one wider than any run inside it.
  const marker=fence?.[1]??'`'.repeat(lines.reduce((width,line)=>Math.max(width,(/^ *(`+)/.exec(line)?.[1]?.length??0)+1),3));
  const opening=fence?first:marker;
  return {units:lines.length,render:(start,end)=>[opening,...lines.slice(start,end),marker].join('\n')};
}

function parseBody(text:string):{source:string;blocks:Block[]} {
  // A pathological reply already needs an attachment; limit work spent building its preview.
  const bounded=text.length>262144?text.slice(0,65536).replace(/\n[^\n]*$/,''):text;
  let source=bounded.replace(/\r\n?/g,'\n');
  let document=parse(source);
  const normalized=rewriteReferences(source,false,document);
  if(normalized!==source){
    source=normalized;
    document=parse(source);
  }
  let headings=0;
  const blocks=document.children.flatMap(node=>{
    if(node.type==='definition')return [];
    if(node.type==='table')return [tableBlock(source,node)];
    if(node.type==='code')return [codeBlock(source,node)];
    if(node.type==='heading'){
      const title=inlineSource(source,node.children);
      if(!title)return [prose(raw(source,node))];
      const trimmed=title.trim();
      const alreadyBold=trimmed.startsWith('**')&&trimmed.endsWith('**')&&trimmed.length>4&&!trimmed.slice(2,-2).includes('**');
      const bold=alreadyBold?title:`**${title}**`;
      // 仅一级标题使用 16px heading-3；二级及以下标题用加粗融入正文块，避免窄栏里字号突兀与标题悬空。
      if(node.depth===1&&headings++<6)return [{units:1,render:()=>markdown(bold,'heading-3')}];
      return [prose(bold)];
    }
    return [prose(raw(source,node))];
  });
  return {source,blocks};
}

export const MAX_CARD_REQUEST_BYTES=29_000;
const PREVIEW_REQUEST_BYTES=16_000;
const MAX_PAGES=4;
// 飞书卡片 JSON 2.0 单卡最多允许 5 个原生 table 组件，超过会触发 230099 错误。
const MAX_CARD_TABLES=5;
export function paginateBody(text:string,measure:(elements:Json[],first:boolean)=>number,complete:boolean):{pages:Json[][];overflow:boolean} {
  // Each unit is one block, one code line, or one table row. Rendering any
  // contiguous range reconstructs its enclosing fence or table header.
  let total=0;
  const body=parseBody(text);
  const sections=body.blocks.map(block=>{
    const start=total;
    total+=block.units;
    return {block,start,end:total};
  });
  function render(start:number,end:number):Json[] {
    const elements:Json[]=[];
    let buffer:string[]=[];
    const flush=()=>{
      if(buffer.length)elements.push(...markdownBody(buffer.join('\n\n')));
      buffer=[];
    };
    for(const section of sections){
      if(section.end<=start)continue;
      if(section.start>=end)break;
      const part=section.block.render(Math.max(0,start-section.start),Math.min(end,section.end)-section.start);
      if(typeof part==='string')buffer.push(part);
      else{flush();elements.push(part);}
    }
    flush();
    return elements;
  }
  function fit(start:number,limit:number,first:boolean){
    let best:Json[]=[];
    let low=start+1,high=total;
    while(low<=high){
      const end=Math.floor((low+high)/2),candidate=render(start,end);
      const tables=candidate.reduce((count,element)=>count+(element.tag==='table'?1:0),0);
      if(candidate.length<=48&&tables<=MAX_CARD_TABLES&&measure(candidate,first)<=limit){
        best=candidate;
        low=end+1;
      }else high=end-1;
    }
    return {end:low-1,elements:best};
  }
  if(text.length<=262144){
    const pages:Json[][]=[];
    let start=0;
    for(let index=0;index<(complete?MAX_PAGES:1);index++){
      const page=fit(start,MAX_CARD_REQUEST_BYTES,index===0);
      if(page.end===total)return {pages:[...pages,page.elements],overflow:false};
      if(page.end===start)break;
      pages.push(page.elements);
      start=page.end;
    }
  }
  const preview=fit(0,complete?PREVIEW_REQUEST_BYTES:MAX_CARD_REQUEST_BYTES-1000,true).elements;
  if(!preview.length&&body.source.trim()){
    // A single oversized line cannot be split without breaking its Markdown.
    // Show an inert excerpt while the attachment carries the exact source.
    const excerpt=Array.from(body.source.trimStart().slice(0,1400)).slice(0,1000).join('').replace(/[\uD800-\uDBFF]$/u,'');
    preview.push({tag:'div',text:{tag:'plain_text',content:`${excerpt}…`,text_size:'normal_v2'},margin:'0px'});
  }
  return {pages:[preview],overflow:true};
}
