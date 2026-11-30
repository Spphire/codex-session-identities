import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,appendFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {ContextHandoff,visibleHistoryDraft} from '../context-handoff.mjs';
import policy from '../bridge-policy.cjs';
const id='019fea6d-89e4-7a13-b105-6a62d27700fa',digest='019fea6d-89e4-7a13-b105-6a62d27700fb';
function fixture(){
  const q={pending:true,errorCode:'encrypted_history_incompatible',desiredRevision:16,desiredIdentityId:'b',runtimeId:'runtime-9'};
  let pid=10,called=[];
  const bridge={connect:async()=>({connected:true}),status:()=>({connected:true,pid}),call:async(method,p)=>{called.push({method,params:p});if(method.endsWith('handoffRead'))return {revision:1,identityRevision:10,contextDigest:digest,opaqueCompactions:1};if(method.endsWith('/read'))return {revision:10};return {status:'applied',verified:true,identityId:'b',revision:11};}};
  let ack;const c={view:()=>({...q}),inflight:new Set(),waiting:new Map(),store:{attachRuntime:(id,runtime)=>{q.runtimeId=runtime},acknowledge:(...a)=>{ack=a}}};
  const h=new ContextHandoff('fixture',bridge,()=>c,{draft:async()=>({summary:'Visible draft',incomplete:true}),now:()=>1000});
  return {h,q,called,c,setPid:v=>pid=v,get ack(){return ack}};
}
test('reviewed handoff is one-use and acknowledges only verified target',async()=>{
  const f=fixture(),p=await f.h.prepare({threadId:id,expectedDesiredRevision:16});
  assert.equal(f.q.runtimeId,'runtime-10');
  assert.equal(f.called.filter(c=>c.method.endsWith('/set')).length,0);
  assert.equal((await f.h.confirm({threadId:id,confirmation:p.confirmation,summary:'Reviewed goal and files'})).verified,true);
  assert.deepEqual(f.called.at(-1).params.contextHandoff,{contextDigest:digest,summary:'Reviewed goal and files'});
  assert.deepEqual(f.ack,[id,'runtime-10',16,'b']);assert.equal(f.c.inflight.size,0);
  await assert.rejects(()=>f.h.confirm({threadId:id,confirmation:p.confirmation,summary:'Again'}),/失效/);
});
test('runtime and queue changes invalidate the handoff before any mutation',async()=>{
  for(const change of [f=>f.setPid(11),f=>f.q.desiredRevision++,f=>f.q.desiredIdentityId='c',f=>f.q.errorCode=null]){
    const f=fixture(),p=await f.h.prepare({threadId:id,expectedDesiredRevision:16});change(f);
    await assert.rejects(()=>f.h.confirm({threadId:id,confirmation:p.confirmation,summary:'Reviewed'}),/变化/);
    assert.equal(f.called.some(c=>c.method.endsWith('/set')),false);
  }
});
test('handoff bridge validates digest and bounded text; force cannot carry handoff',()=>{
  const params={threadId:id,identityId:'b',expectedRevision:10,contextHandoff:{contextDigest:digest,summary:'Reviewed'}};
  assert.equal(policy.panelRequestPolicy({id:1,method:'thread/identity/set',params},{ready:true}).action,'forward');
  for(const h of [{...params.contextHandoff,summary:''},{...params.contextHandoff,summary:'文'.repeat(11000)},{...params.contextHandoff,extra:1},{contextDigest:'bad',summary:'x'}])assert.equal(policy.panelRequestPolicy({id:1,method:'thread/identity/set',params:{...params,contextHandoff:h}},{ready:true}).action,'reject');
  assert.equal(policy.panelRequestPolicy({id:1,method:'thread/identity/forceSet',params},{ready:true,identityForceRevision:1}).action,'reject');
});
test('draft reads visible response text only and reports excerpts explicitly',async()=>{
  const home=await mkdtemp(join(tmpdir(),'visible-handoff-'));
  try{
    await mkdir(join(home,'sessions'));const path=join(home,'sessions','fixture.jsonl');
    const records=[{type:'response_item',payload:{type:'reasoning',summary:[{text:'HIDDEN_SUMMARY'}],encrypted_content:'CIPHER'}},{type:'response_item',payload:{type:'message',role:'developer',content:[{type:'input_text',text:'SYSTEM_SECRET'}]}},...Array.from({length:25},(_,i)=>({type:'response_item',payload:{type:'message',role:i%2?'assistant':'user',content:[{type:i%2?'output_text':'input_text',text:`Visible message ${i}`}],encrypted_content:'CIPHER'}}))];
    await writeFile(path,records.map(r=>JSON.stringify(r)).join('\n')+'\n');
    const db=new DatabaseSync(join(home,'state_5.sqlite'));db.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT)');db.prepare('INSERT INTO threads VALUES (?,?)').run(id,path);db.close();
    const draft=await visibleHistoryDraft(home,id);assert.equal(draft.incomplete,true);assert.equal(draft.visibleMessages,25);assert.equal(draft.includedMessages,16);assert.ok(draft.summary.includes('Visible message 24'));assert.ok(!/HIDDEN_SUMMARY|SYSTEM_SECRET|CIPHER/.test(draft.summary));
  }finally{await rm(home,{recursive:true,force:true})}
});


test('large histories use a bounded visible tail and disclose omitted history',async()=>{
  const home=await mkdtemp(join(tmpdir(),'large-visible-handoff-'));
  try{
    const path=join(home,'fixture.jsonl');
    const message=text=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n';
    await writeFile(path,message('OLD_VISIBLE_MESSAGE_NOT_IN_TAIL'));
    // Valid UTF-8 records cause the tail boundary to land inside an ignored record.
    const block=JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'PRIVATE_TOOL_OUTPUT_'+ '文'.repeat(350000)}})+'\n';
    for(let i=0;i<65;i++)await appendFile(path,block);
    await appendFile(path,message('Recent visible 中文 nonce 42')+message('Continue current work'));
    const db=new DatabaseSync(join(home,'state_5.sqlite'));db.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT)');db.prepare('INSERT INTO threads VALUES (?,?)').run(id,path);db.close();
    const value=await visibleHistoryDraft(home,id);
    assert.equal(value.tailOnly,true);assert.ok(value.historyBytes>64*1024*1024);assert.ok(value.scannedBytes<=8*1024*1024+4);
    assert.equal(value.visibleMessages,2);assert.equal(value.includedMessages,2);
    assert.match(value.summary,/较早历史未读取/);assert.match(value.summary,/Recent visible 中文 nonce 42/);
    assert.doesNotMatch(value.summary,/OLD_VISIBLE_MESSAGE_NOT_IN_TAIL|PRIVATE_TOOL_OUTPUT/);
    await appendFile(path,'{"incomplete":');await assert.rejects(()=>visibleHistoryDraft(home,id),/历史发生变化|历史记录不完整/);
  }finally{await rm(home,{recursive:true,force:true})}
});
