#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, realpathSync, openSync, closeSync, renameSync, constants } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, readSecret } from './config.js';
import { Store } from './store.js';
import { T3Client } from './t3.js';
import { FeishuGateway } from './feishu.js';
import { Bridge } from './bridge.js';
import { errorCode } from './cards.js';
import { runLocked } from './lock.js';

function arg(name:string):string|undefined{
  const i=process.argv.indexOf(name);
  if(i<0)return undefined;
  const next=process.argv[i+1];
  return next&&!next.startsWith('--')?next:undefined;
}
const configPath=resolve(arg('--config')??process.env.T3_FEISHU_CONFIG??join(homedir(),'.config/t3-feishu/config.json'));
const command=process.argv[2]??'help';
const print=(value:unknown)=>console.log(JSON.stringify(value));
const log=(event:string,detail?:Record<string,unknown>)=>print({time:new Date().toISOString(),event,...detail});
function privateWrite(file:string,text:string):void{
  const dir=dirname(file);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const tmp=join(dir,`.${randomBytes(8).toString('hex')}.tmp`);
  const flags=constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0);
  const fd=openSync(tmp,flags,0o600);
  try{
    writeFileSync(fd,text,'utf8');
  }finally{
    closeSync(fd);
  }
  renameSync(tmp,file);
}
async function main():Promise<void>{
  if(command==='help'||command==='--help'){
    console.log('T3-feishu\n\nsetup --credentials <private env file> [--config <path>]\ndoctor [--config <path>]\nserve [--config <path>]\nstatus [--config <path>]\npair-code [--config <path>]\nservice install|uninstall [--config <path>]\n\nSupports T3 Code orchestration protocol 2. Node >=22.16 required.');return;
  }
  if(command==='setup'){
    if(existsSync(configPath))throw new Error('Configuration already exists; refusing to overwrite it');
    const source=arg('--credentials');if(!source)throw new Error('Specify --credentials');
    const env:Record<string,string>={};
    for(const line of readFileSync(source,'utf8').split(/\r?\n/)){
      const m=/^\s*(?:export\s+)?([\w]+)\s*[:=]\s*(.*?)\s*$/.exec(line);if(m)env[m[1]!.toLowerCase()]=m[2]!.replace(/^['"]|['"]$/g,'');
    }
    const appId=env.app_id??env.feishu_app_id,secret=env.app_secret??env.feishu_app_secret;
    if(!appId||!secret)throw new Error('Credentials need app_id and app_secret');
    const base=dirname(configPath),tokenFile=join(base,'t3.token'),secretFile=join(base,'feishu.secret'),pairingTokenFile=join(base,'pairing-code');
    privateWrite(secretFile,secret+'\n');privateWrite(pairingTokenFile,randomBytes(18).toString('base64url')+'\n');
    if(!existsSync(tokenFile)){
      // Capture credentials; never inherit subprocess stdout/stderr into ordinary logs.
      const token=execFileSync('t3',['auth','session','issue','--label','t3-feishu','--scope','orchestration:read','--scope','orchestration:operate','--ttl','30d','--token-only'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
      if(!token||/\s/.test(token))throw new Error('Unexpected token issuance response');privateWrite(tokenFile,token+'\n');
    }
    privateWrite(configPath,JSON.stringify({t3:{origin:arg('--origin')??'http://127.0.0.1:3773',tokenFile},feishu:{appId,secretFile,pairingTokenFile,allowedUsers:[]},stateDirectory:join(homedir(),'.local/state/t3-feishu'),discovery:{enabled:true,projectIds:[],roots:[],providers:[]},defaults:{provider:'antigravity'},pollMs:3000,maxAttachmentBytes:31457280},null,2)+'\n');
    print({configured:true,config:configPath,next:'Run doctor, then serve. Use pair-code to pair the owner privately.'});return;
  }
  const config=loadConfig(configPath);
  if(command==='serve'&&!process.argv.includes('--lock-held')){
    process.exitCode=await runLocked(config.stateDirectory,fileURLToPath(import.meta.url),process.argv.slice(2));
    if(process.exitCode===73)log('already-running');
    return;
  }
  if(command==='pair-code'){
    if(!config.feishu.pairingTokenFile)throw new Error('Pairing is not configured');
    // This explicit command intentionally displays only the one-time pairing code.
    console.log(`/pair ${readSecret(config.feishu.pairingTokenFile)}`);return;
  }
  if(command==='status'){
    const file=join(config.stateDirectory,'bridge.sqlite');
    if(!existsSync(file)){print({initialized:false});return;}
    const db=new DatabaseSync(file,{readOnly:true});
    try{print({bindings:db.prepare('SELECT COUNT(*) as count FROM bindings').get(),paired:!!db.prepare("SELECT 1 FROM meta WHERE key='ownerId'").get(),lastSuccessfulPoll:db.prepare("SELECT value FROM meta WHERE key='lastSuccessfulPoll'").get(),inbox:db.prepare('SELECT state,COUNT(*) as count FROM inbox GROUP BY state').all(),outbox:db.prepare('SELECT state,COUNT(*) as count FROM outbox GROUP BY state').all()})}finally{db.close()}return;
  }
  if(command==='service'){
    if(process.platform!=='linux')throw new Error('Service installation requires Linux systemd');
    const file=join(homedir(),'.config/systemd/user/t3-feishu.service');
    if(process.argv[3]==='uninstall'){
      try{execFileSync('systemctl',['--user','disable','--now','t3-feishu.service'])}catch{/* service may already be disabled or missing */}
      if(existsSync(file))unlinkSync(file);
      execFileSync('systemctl',['--user','daemon-reload']);
      return;
    }
    if(process.argv[3]!=='install')throw new Error('Specify service install or uninstall');
    const entry=fileURLToPath(import.meta.url);
    const quote=(s:string)=>'"'+s.replaceAll('%','%%').replaceAll('$','$$').replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\n','\\n').replaceAll('\r','\\r')+'"';
    const workingDirectory=realpathSync(join(dirname(entry),'..'));
    if(/[\r\n]/.test(workingDirectory))throw new Error('Unsupported service directory');
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,`[Unit]\nDescription=T3 Code Feishu bridge\nAfter=network-online.target t3code.service\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory.replaceAll('%','%%')}\nExecStart=${quote(process.execPath)} ${quote(entry)} serve --config ${quote(configPath)}\nRestart=on-failure\nRestartSec=5\nTimeoutStopSec=40\nUMask=0077\nNoNewPrivileges=true\n\n[Install]\nWantedBy=default.target\n`);
    execFileSync('systemctl',['--user','daemon-reload']);execFileSync('systemctl',['--user','enable','--now','t3-feishu.service']);print({installed:true});return;
  }
  const t3=new T3Client({origin:config.t3.origin,tokenFile:config.t3.tokenFile});
  let onFatal:(()=>void)|undefined;
  const feishu=new FeishuGateway({appId:config.feishu.appId,appSecret:readSecret(config.feishu.secretFile),domain:config.feishu.domain,allowBotMessages:!!config.feishu.allowedBots?.length},{diagnostic:log,onFatalError:()=>onFatal?.()});
  if(command==='doctor'){
    let ownerConfigured=!!config.feishu.ownerId;
    const stateFile=join(config.stateDirectory,'bridge.sqlite');
    if(!ownerConfigured&&existsSync(stateFile)){
      const db=new DatabaseSync(stateFile,{readOnly:true});
      try{ownerConfigured=!!db.prepare("SELECT 1 FROM meta WHERE key='ownerId'").get()}finally{db.close()}
    }
    try{const info=await t3.info();await t3.connect();const threads=await t3.threads();const bot=await feishu.botId();print({t3Version:info.version,versionSupported:true,t3Connected:true,threadCount:threads.length,feishuCredentialsValid:!!bot,ownerConfigured})}
    finally{await t3.close();await feishu.close()}return;
  }
  if(command!=='serve')throw new Error('Unknown command');
  const store=new Store(config.stateDirectory),bridge=new Bridge(config,store,t3,feishu,log);
  let shutdown:Promise<void>|undefined;
  const stop=()=>shutdown??=(async()=>{await bridge.stop();store.close();log('stopped')})();
  const exitWith=(code:number)=>{void stop().catch(()=>{}).finally(()=>process.exit(code));};
  onFatal=()=>exitWith(1);
  process.on('SIGTERM',()=>exitWith(0));process.on('SIGINT',()=>exitWith(0));
  try{await bridge.start();log('ready',{paired:!!config.feishu.ownerId})}catch(e){await stop();throw e}
}
main().catch(error=>{console.error(JSON.stringify({event:'fatal',kind:errorCode(error)}));process.exitCode=1});
