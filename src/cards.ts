import type { AnsweredRequest, Json, PlatformMessage, PendingRequest } from './types.js';

type CardOptions = {
  details?: string; source?: string; complete?: boolean; statusOnly?: boolean;
  model?: string; effort?: string; context?: string; mention?: string;
};
type CardButton = { label: string; token: string };

// Card markdown supports native tags such as <at>; user-provided text must stay text.
const safe = (text: string): string => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const footerText = (text:string):string => safe(text).replace(/[\\`*_\[\]~]/g,'\\$&');
function markdownLines(content:string):{text:string;quoted:boolean;simpleQuote?:string}[] {
  let fence:{mark:string;width:number;quoteDepth:number}|undefined;
  return content.split('\n').map(line=>{
    // Preserve only Markdown's structural quote markers. Feishu tags and
    // literal comparison operators (including inside fenced code) stay text.
    const quotes=[...line.matchAll(/ {0,3}>[ \t]?/gy)].slice(0,fence?.quoteDepth);
    const prefix=quotes.map(match=>match[0]).join('');
    const body=line.slice(prefix.length);
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    const simple=quotes.length===1&&!fence&&!marker&&!/^(?: {4}|\t| {0,3}(?:#|\||[-+*]\s|\d+[.)]\s|[-*_]{3,}\s*$))/.test(body)&&!body.includes('`');
    if(marker){
      const run=marker[1]!,tail=marker[2]!;
      if(fence){
        if(run[0]===fence.mark&&run.length>=fence.width&&!tail.trim())fence=undefined;
      }else if(run[0]==='~'||!tail.includes('`'))fence={mark:run[0]!,width:run.length,quoteDepth:quotes.length};
    }
    return {text:prefix+safe(body),quoted:quotes.length>0,simpleQuote:simple?safe(body.trimEnd()):undefined};
  });
}
const safeMarkdown = (content:string):string => markdownLines(content).map(line=>line.text).join('\n');
const markdown = (content: string, textSize = 'normal'): Json => ({tag:'markdown',content:safeMarkdown(content),text_size:textSize,margin:'0px'});

function messageBody(content:string):Json[] {
  const lines=markdownLines(content);
  const parts:Json[]=[];
  const push=(text:string)=>{
    if(text.trim())parts.push({tag:'markdown',content:text,text_size:'normal',margin:'0px'});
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
const panel = (title: string, content: string, expanded = false): Json => ({
  tag:'collapsible_panel',expanded,padding:'0px',vertical_spacing:'4px',margin:'0px',
  header:{title:{tag:'plain_text',content:title,text_size:'notation',text_color:'grey'},padding:'0px',
    icon:{tag:'standard_icon',token:'down-small-ccm_outlined',size:'16px 16px'},icon_position:'right'},
  elements:[markdown(content,'notation')],
});

export function normalizeCardContent(content: string): string {
  if (!content.includes('t3-context://')) return content;
  let changed = false;
  const document = JSON.parse(content, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const element = value as Json;
      if (element.tag === 'markdown' && typeof element.content === 'string') {
        // Mac's composer embeds local attachment references in its Markdown.
        // Feishu treats image URLs as image keys; the actual files are sent separately.
        const text = element.content.replace(/!?\[((?:\\.|[^\]\\\r\n])*)\]\(t3-context:\/\/[^\s)]+\)/g, '$1');
        changed ||= text !== element.content;
        element.content = text;
      }
    }
    return value;
  });
  return changed ? JSON.stringify(document) : content;
}

export function card(title: string, text: string, buttons: CardButton[] = [], questions?: PendingRequest['questions'], options: CardOptions = {}): PlatformMessage {
  const reply = title === 'T3 回复' || title === 'Agy / T3 回复' || title === 'T3 正在回复';
  const input = title === '用户消息';
  const progress = title === '执行进度';
  const thinking = title === '思考过程';
  const interaction = title === '需要审批' || title === '需要回答' || title === '已回答' || title === '审批已处理';
  const elements: Json[] = [];
  const body = text || '（无文字内容）';
  if (options.statusOnly) {
    elements.push(markdown([title,text].filter(Boolean).join(' · '),'notation'));
  } else if (thinking) {
    elements.push(panel(options.complete ? '思考过程' : '思考中', body));
  } else if (progress) {
    const complete=options.complete ?? text.includes('本轮已结束');
    const history=panel(complete?'本轮已结束':'执行中',body,!complete);
    Object.assign(history.header as Json,{width:'auto_when_fold',icon_position:'follow_text'});
    elements.push(history);
  } else {
    if (!reply && !input) elements.push(markdown(title,'notation'));
    elements.push(...(reply||input?messageBody(body):[markdown(body)]));
    if (options.details) elements.push(panel('详情', options.details));
    if (reply || input) {
      const runtime=options.model?`**${footerText(options.model)}**`:undefined;
      const effort=options.effort?`(${footerText(options.effort)})`:undefined;
      const source=options.source||(input?'用户消息 · T3':runtime?undefined:'T3');
      const details=[source&&footerText(source),[runtime,effort].filter(Boolean).join(' '),
        options.context&&footerText(options.context)].filter(Boolean).join(' · ');
      const mention=reply&&/^ou_[\w-]+$/.test(options.mention??'')?` · </font><at id="${options.mention}"></at>`:'</font>';
      elements.push({tag:'hr',margin:'0px'});
      elements.push({tag:'markdown',content:`<font color='grey'>${details}${mention}`,text_size:'notation',margin:'0px'});
    }
  }
  const button = (b: CardButton): Json => ({
    tag:'button',text:{tag:'plain_text',content:b.label},type:'text',size:'small',
    behaviors:[{type:'callback',value:{token:b.token}}],
  });
  if (questions?.length && buttons[0]) {
    const fields: Json[] = [];
    questions.forEach((q,i) => {
      fields.push(markdown(q.text));
      if (q.options.length) {
        fields.push({tag:q.multiple?'multi_select_static':'select_static',name:`q${i}`,required:true,width:'fill',
          placeholder:{tag:'plain_text',content:q.multiple?'请选择答案（可多选）':'请选择一个答案'},
          options:q.options.map((label,index)=>({text:{tag:'plain_text',content:label},value:`option_${index}`}))});
      } else {
        fields.push({tag:'input',name:`q${i}`,input_type:'multiline_text',required:true,width:'fill',
          placeholder:{tag:'plain_text',content:'输入回答'},max_length:1000,rows:1,auto_resize:true,max_rows:4});
      }
    });
    // Card 2.0 drops the legacy top-level value on form buttons. Match
    // FeiRelay's callback behavior and retain the token in the form button name.
    fields.push({tag:'button',text:{tag:'plain_text',content:buttons[0].label},type:'text',size:'small',
      name:`submit_${buttons[0].token}`,form_action_type:'submit',
      behaviors:[{type:'callback',value:{token:buttons[0].token}}]});
    elements.push({tag:'form',name:'answers',elements:fields});
  } else if (buttons.length) {
    elements.push({tag:'column_set',flex_mode:'none',horizontal_spacing:'8px',columns:buttons.map(b => ({tag:'column',width:'auto',padding:'0px',elements:[button(b)]}))});
  }
  return {type:'interactive',content:normalizeCardContent(JSON.stringify({schema:'2.0',config:{update_multi:true,width_mode:reply || input || interaction || progress || thinking ? 'default' : 'compact'},body:{padding:'12px 12px',vertical_spacing:'8px',elements}}))};
}
export function answeredCard(request: AnsweredRequest): PlatformMessage {
  return card('已回答',request.questions.map(question=>{
    const answer=request.answers[question.id];
    return `${question.text}\n\n你的回答：${answer?.length?answer.join('、'):'未填写'}`;
  }).join('\n\n'));
}
export function splitText(text: string, limit = 6000): string[] {
  const chars = Array.from(text || '（无文字内容）'), parts:string[]=[];
  for(let i=0;i<chars.length;i+=limit) parts.push(chars.slice(i,i+limit).join(''));
  return parts;
}
export function errorCode(error: unknown): string {
  // Errors from either platform may embed tokens, URLs or message bodies.
  return error instanceof Error ? error.constructor.name : 'UnknownError';
}
