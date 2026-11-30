import {DatabaseSync} from 'node:sqlite';
import {createReadStream} from 'node:fs';
import {realpath,stat} from 'node:fs/promises';
import {join,relative,isAbsolute} from 'node:path';
import {randomBytes} from 'node:crypto';

const fail=message=>{throw new Error(message)};
const validId=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);
const utf8Cut=(text,bytes)=>{let value=text;while(Buffer.byteLength(value)>bytes)value=value.slice(0,Math.floor(value.length*.95));return value;};

// Extract only saved user/assistant text, never reasoning, tools, credentials or
// ciphertext fields. Excerpts are explicitly incomplete and require review.
export async function visibleHistoryDraft(home,threadId){
  let db,path;
  try{db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000');path=db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(threadId)?.rollout_path;}
  finally{db?.close()}
  if(typeof path!=='string'||!path.endsWith('.jsonl'))fail('未找到可读的会话历史，未进行切换。');
  const root=await realpath(home),file=await realpath(path),rel=relative(root,file);
  if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('../')||rel.startsWith('..\\'))fail('历史文件不在当前 Codex 目录中。');
  const before=await stat(file);
  const fullLimit=64*1024*1024,tailLimit=8*1024*1024;
  const tailOnly=before.size>fullLimit,start=tailOnly?Math.max(0,before.size-tailLimit):0;
  const readLimit=tailOnly?tailLimit:fullLimit;
  // Discard the partial first record when the bounded tail begins mid-line.
  // This also removes a possible partial UTF-8 code point at that boundary.
  const stream=createReadStream(file,{encoding:'utf8',start,end:Math.max(0,before.size-1)});let buffer='',bytes=0,total=0,timedOut=false,discardPrefix=start>0;
  const messages=[];const timer=setTimeout(()=>{timedOut=true;stream.destroy(new Error('读取历史超时'));},10000);timer.unref();
  try{for await(const chunk of stream){
    bytes+=Buffer.byteLength(chunk);if(bytes>readLimit+4)fail('读取历史超出限制。');buffer+=chunk;
    if(discardPrefix){const boundary=buffer.indexOf('\n');if(boundary<0){buffer='';continue;}buffer=buffer.slice(boundary+1);discardPrefix=false;}
    let end;
    while((end=buffer.indexOf('\n'))!==-1){
      const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(line.length>8*1024*1024)fail('历史记录过大，无法生成可靠草稿。');if(!line.trim())continue;
      let record;try{record=JSON.parse(line)}catch{fail('历史记录不完整，请稍后重试。')}
      const item=record.type==='response_item'?record.payload:null;
      if(item?.type!=='message'||!['user','assistant'].includes(item.role))continue;
      const text=(item.content??[]).filter(c=>['input_text','output_text'].includes(c.type)&&typeof c.text==='string').map(c=>c.text).join('\n').trim();if(!text)continue;
      total++;const excerpt=text.length>1800?text.slice(0,900)+'\n[本条中段已省略]\n'+text.slice(-900):text;
      messages.push({role:item.role,text:excerpt,excerpt:excerpt!==text});if(messages.length>16)messages.shift();
    }
    if(buffer.length>8*1024*1024)fail('历史记录过大，无法生成可靠草稿。');
  }}finally{clearTimeout(timer);stream.destroy()}
  const after=await stat(file);if(timedOut||buffer.trim()||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ino!==after.ino)fail('生成草稿期间历史发生变化，请重新生成。');
  if(!messages.length)fail('没有可读取的用户或助手文本，请手工整理交接内容。');
  const coverage=tailOnly?'本草稿仅扫描历史末尾最多 8 MiB，较早历史未读取；以下消息计数仅代表本次扫描。\n':'';
  const header=coverage+'身份切换交接草稿（仅从保存的可见对话截取，不是完整历史或密文解密结果）。\n请核对当前目标、已完成工作、待办和相关文件；缺失的信息需补充或查阅原会话。\n\n';
  const body=messages.map(m=>`[${m.role==='user'?'用户':'助手'}]\n${m.text}`).join('\n\n');
  return {summary:header+utf8Cut(body,28000),visibleMessages:total,includedMessages:messages.length,incomplete:true,tailOnly,historyBytes:before.size,scannedBytes:bytes};
}

export class ContextHandoff {
  constructor(home,bridge,getCoordinator,{draft=visibleHistoryDraft,now=()=>Date.now()}={}){this.home=home;this.bridge=bridge;this.coordinator=getCoordinator;this.draft=draft;this.now=now;this.tickets=new Map();}
  async prepare({threadId,expectedDesiredRevision}){
    if(!validId(threadId))fail('无效的会话。');
    if(!(await this.bridge.connect()).connected)fail('身份后端未连接。');
    const c=this.coordinator(),q=c?.view(threadId);
    if(!q?.pending||q.errorCode!=='encrypted_history_incompatible'||q.desiredRevision!==expectedDesiredRevision||c.inflight.has(threadId))fail('切换请求已变化，请刷新。');
    const pid=this.bridge.status().pid;
    let context;try{context=await this.bridge.call('thread/identity/handoffRead',{threadId},15000,pid)}catch(error){if(/method|not found|unknown|unsupported/i.test(error.message))fail('当前后端未加载上下文交接功能，请正常重启 Codex 后重试。');throw error;}
    const native=await this.bridge.call('thread/identity/read',{threadId},10000,pid);
    if(context.revision!==1||context.identityRevision!==native.revision||context.opaqueCompactions<1)fail('当前上下文不符合交接条件，请刷新。');
    const value=await this.draft(this.home,threadId);
    if(!this.bridge.status().connected||this.bridge.status().pid!==pid||c.view(threadId).desiredRevision!==q.desiredRevision)fail('后端或切换请求发生变化，请重试。');
    for(const [key,t] of this.tickets)if(t.expires<this.now()||t.threadId===threadId)this.tickets.delete(key);
    if(this.tickets.size>=32)fail('待确认交接过多，请稍后重试。');
    if(q.runtimeId!==`runtime-${pid}`)c.store.attachRuntime(threadId,`runtime-${pid}`,q.runtimeId??null);
    const confirmation=randomBytes(32).toString('hex');
    this.tickets.set(confirmation,{threadId,pid,revision:q.desiredRevision,identityId:q.desiredIdentityId,nativeRevision:native.revision,contextDigest:context.contextDigest,expires:this.now()+300000});
    return {...value,confirmation,identityId:q.desiredIdentityId,opaqueCompactions:context.opaqueCompactions};
  }
  async confirm({threadId,confirmation,summary}){
    const t=this.tickets.get(confirmation);this.tickets.delete(confirmation);
    if(!t||t.threadId!==threadId||t.expires<this.now())fail('交接确认已失效，请重新生成。');
    if(typeof summary!=='string'||!summary.trim()||Buffer.byteLength(summary)>32768)fail('请填写交接内容，最多 32768 字节。');
    const c=this.coordinator(),q=c?.view(threadId);
    if(!this.bridge.status().connected||this.bridge.status().pid!==t.pid||!q?.pending||q.errorCode!=='encrypted_history_incompatible'||q.desiredRevision!==t.revision||q.desiredIdentityId!==t.identityId||c.inflight.has(threadId))fail('后端或切换请求已变化，请重新生成。');
    c.inflight.add(threadId);
    try{
      let result;
      try{result=await this.bridge.call('thread/identity/set',{threadId,identityId:t.identityId,expectedRevision:t.nativeRevision,contextHandoff:{contextDigest:t.contextDigest,summary:summary.trim()}},60000,t.pid)}catch(error){
        if(/encrypted_history_context_changed/.test(error.message))fail('预览后上下文已变化，请重新生成交接草稿。');
        if(/超时|timeout|断开|stopped/i.test(error.message)&&this.bridge.status().connected&&this.bridge.status().pid===t.pid){
          try{const observed=await this.bridge.call('thread/identity/read',{threadId},10000,t.pid);if(observed.verified&&observed.identityId===t.identityId&&observed.revision===t.nativeRevision+1)result=observed;}catch{}
        }
        if(!result)throw error;
      }
      if(result.status==='busy')fail('会话仍有运行中的任务；未强制停止，请空闲后重新交接。');
      if(!result.verified||result.identityId!==t.identityId)fail('身份尚未确认，未标记成功。请刷新。');
      if(!this.bridge.status().connected||this.bridge.status().pid!==t.pid)fail('后端已变化，请刷新核验实际身份。');
      c.store.acknowledge(threadId,`runtime-${t.pid}`,t.revision,t.identityId);c.waiting.delete(threadId);
      return {status:'applied',verified:true,identityId:t.identityId,revision:result.revision,handoff:true};
    }finally{c.inflight.delete(threadId)}
  }
}
