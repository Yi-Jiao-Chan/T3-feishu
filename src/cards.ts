import type { Json, PlatformMessage, PendingRequest } from './types.js';

export function card(title: string, text: string, buttons: {label:string;token:string}[] = [], questions?: PendingRequest['questions']): PlatformMessage {
  const elements: Json[] = [{ tag: 'markdown', content: text || '（无文字内容）' }];
  const button = (b: {label:string;token:string}, submit = false): Json => ({
    tag: 'button', text: {tag:'plain_text',content:b.label}, type:'default',
    ...(submit ? { name:'submit', form_action_type:'submit' } : {}),
    behaviors:[{type:'callback',value:{token:b.token}}],
  });
  if (questions?.length && buttons[0]) {
    elements.push({tag:'form',name:'answers',elements:[
      ...questions.map((q,i) => ({tag:'input',name:`q${i}`,label:{tag:'plain_text',content:q.text.slice(0,200)},label_position:'top',required:true,
        placeholder:{tag:'plain_text',content:q.options.length ? `可选：${q.options.join(' / ').slice(0,180)}` : '输入回答'},max_length:4000})),
      button(buttons[0],true),
    ]});
  } else if (buttons.length) {
    elements.push({tag:'column_set',flex_mode:'flow',columns:buttons.map(b => ({tag:'column',width:'weighted',weight:1,elements:[button(b)]}))});
  }
  return {type:'interactive',content:JSON.stringify({schema:'2.0',config:{update_multi:true},header:{title:{tag:'plain_text',content:title.slice(0,100)},template:'blue'},body:{elements}})};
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
