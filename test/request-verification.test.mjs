import test from 'node:test';
import assert from 'node:assert/strict';
import {RequestVerification} from '../request-verification.mjs';
import {loadedIdentityStatus} from '../public/identity-status.js';

function fixture(){
  const state={runtimeId:'runtime-42',appliedRevision:1,appliedIdentityId:'a',pending:false};
  const native={identityId:'a',revision:1,verified:true};
  const runtime={pid:42,connected:true};
  const bridge={status:()=>runtime,call:async()=>({...native})};
  const tracker=new RequestVerification(bridge,{read:()=>({...state})});
  const event=(method,turn='turn',extra={})=>({method,params:{threadId:'thread',turnId:turn,...extra}});
  const start=()=>tracker.handle(event('turn/started'));
  const observe=()=>tracker.handle(event('bridge/inference/observed'));
  const complete=(turn={status:'completed'})=>tracker.handle(event('turn/completed','turn',{turn:{id:'turn',...turn}}));
  return {tracker,state,native,runtime,start,observe,complete,event};
}

test('identity acknowledgement is not model verification; an empty turn is insufficient',async()=>{
  const f=fixture();assert.equal(f.tracker.view('thread').status,'unverified');
  await f.start();await f.complete();assert.equal(f.tracker.view('thread').status,'unverified');
});
test('actual model output plus completed turn verifies only the captured binding',async()=>{
  const f=fixture();await f.start();await f.observe();await f.complete();
  assert.deepEqual(f.tracker.view('thread'),{status:'succeeded',turnId:'turn'});
  f.state.appliedRevision++;assert.equal(f.tracker.view('thread').status,'unverified');
});
for(const kind of ['runtime','revision','native','pending','disconnect'])test(`stale evidence is ignored after ${kind} changes`,async()=>{
  const f=fixture();await f.start();await f.observe();
  if(kind==='runtime')f.runtime.pid=43;
  if(kind==='revision')f.state.appliedRevision++;
  if(kind==='native')f.native.revision++;
  if(kind==='pending')f.state.pending=true;
  if(kind==='disconnect')f.runtime.connected=false;
  await f.complete();assert.equal(f.tracker.view('thread').status,'unverified');
});
test('encrypted failure is classified without retaining backend text or prompts',async()=>{
  const f=fixture();await f.start();await f.complete({status:'failed',error:{message:'SECRET invalid_encrypted_content: reasoning hydration failed'}});
  assert.equal(f.tracker.view('thread').code,'encrypted_history_incompatible');
  assert.doesNotMatch(JSON.stringify(f.tracker.view('thread')),/SECRET|hydration/);
});
test('older async completion cannot overwrite a newer turn outcome',async()=>{
  const f=fixture();await f.start();await f.observe();
  let release;f.tracker.bridge.call=()=>new Promise(r=>{release=r;});
  const old=f.complete();await new Promise(r=>setImmediate(r));
  f.tracker.bridge.call=async()=>({...f.native});
  await f.tracker.handle(f.event('turn/started','newer'));
  release({...f.native});await old;
  assert.equal(f.tracker.view('thread').status,'unverified');
});
test('close discards in-flight evidence safely',async()=>{
  const f=fixture();await f.start();await f.observe();f.tracker.close();await f.complete();
  assert.equal(f.tracker.view('thread').status,'unverified');
});
test('UI states describe loading and model evidence separately',()=>{
  assert.match(loadedIdentityStatus(),/尚未验证/);
  assert.match(loadedIdentityStatus({status:'succeeded'}),/模型请求成功/);
  assert.match(loadedIdentityStatus({status:'failed',code:'encrypted_history_incompatible'}),/历史密文不兼容/);
});
