import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ToolHealth} from '../tool-health.mjs';
import {BrowserHealth} from '../browser-health.mjs';
import {panelServer} from '../server.mjs';
const id='01a16269-6419-7f33-9843-93c35da768cb';
test('Desktop bootstrap failure prevents misleading per-chat browser reloads',async()=>{
  const bridge=fixture();const health=new BrowserHealth(bridge,{desktopHealth:async()=>({state:'unavailable',reason:'featureBootstrapTimeout',restartRequired:true})});
  const report=await health.diagnose(id);assert.equal(report.status,'desktopUnavailable');assert.equal(report.confirmation,undefined);assert.equal(report.pageAccessVerified,false);assert.equal(bridge.calls.length,0);
  await assert.rejects(()=>health.recover({threadId:id,confirmation:'old-ticket'}),/桌面浏览器控制服务未启动/);assert.equal(bridge.calls.length,0);
});
function fixture(){
  const bridge=new EventEmitter();bridge.pid=10;bridge.calls=[];bridge.close=()=>{};
  bridge.status=()=>({connected:true,pid:bridge.pid});bridge.connect=async()=>bridge.status();
  bridge.call=async(method,params)=>{bridge.calls.push({method,params});if(method==='bridge/tools/capabilities')return{revision:1};if(method==='mcpServerStatus/list')return{data:[{name:'browser',runtimeStatus:'failed',authStatus:'notLoggedIn',tools:{navigate:{description:'secret'}},toolsError:'Bearer secret',httpOrigin:'https://secret.invalid'}],nextCursor:null};return{};};return bridge;
}
test('diagnostic targets the thread, filters sensitive payload and never executes tools',async()=>{
  const bridge=fixture();const result=await new ToolHealth(bridge).diagnose(id);
  assert.equal(result.status,'observed');assert.equal(result.servers[0].toolCount,1);assert.equal(result.servers[0].discoveryFailed,true);
  assert.doesNotMatch(JSON.stringify(result),/secret/);assert.equal(bridge.calls[1].params.threadId,id);
  assert.deepEqual(bridge.calls.map(x=>x.method),['bridge/tools/capabilities','mcpServerStatus/list']);
});
test('recovery requires a fresh one-use confirmation and global scope, and only reports queued',async()=>{
  const bridge=fixture();const health=new ToolHealth(bridge);
  let report=await health.diagnose(id);
  await assert.rejects(()=>health.recover({threadId:id,confirmation:report.confirmation,scope:'thread'}));
  assert.equal(bridge.calls.filter(x=>x.method==='config/mcpServer/reload').length,0);
  report=await health.diagnose(id);bridge.pid++;
  await assert.rejects(()=>health.recover({threadId:id,confirmation:report.confirmation,scope:'all-loaded-threads'}),/后端已变化/);
  report=await health.diagnose(id);
  const input={threadId:id,confirmation:report.confirmation,scope:'all-loaded-threads'};
  const result=await health.recover(input);assert.equal(result.status,'queued');assert.match(result.message,/尚未验证/);
  await assert.rejects(()=>health.recover(input));assert.equal(bridge.calls.filter(x=>x.method==='config/mcpServer/reload').length,1);
});
test('unknown bridge, malformed inventory and backend errors fail closed without leaking messages',async()=>{
  const bridge=fixture();const health=new ToolHealth(bridge);
  bridge.call=async()=>{throw new Error('Bearer secret');};
  assert.equal((await health.diagnose(id)).status,'unsupported');
  bridge.call=async method=>method==='bridge/tools/capabilities'?{revision:1}:{data:null};
  const result=await health.diagnose(id);assert.equal(result.status,'unavailable');assert.equal(result.confirmation,undefined);assert.doesNotMatch(JSON.stringify(result),/secret/);
  await assert.rejects(()=>health.diagnose('../invalid'));
});
test('tool HTTP endpoints require panel token, origin and explicit recovery confirmation',async()=>{
  const home=await mkdtemp(join(tmpdir(),'tools-http-'));const bridge=fixture();let server;
  try{
    server=panelServer({codexDirectory:home,switcherDirectory:join(home,'switcher'),bridge});server.listen(0,'127.0.0.1');await once(server,'listening');
    const base=`http://127.0.0.1:${server.address().port}`;
    const post=(route,body,headers={})=>fetch(base+'/api/tools/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Codex-Identity-Access':server.identityAccessToken,Origin:base,...headers},body:JSON.stringify(body)});
    assert.equal((await post('diagnose',{threadId:id},{'X-Codex-Identity-Access':''})).status,401);
    assert.equal((await post('diagnose',{threadId:id},{Origin:'http://evil.invalid'})).status,403);
    assert.equal((await post('recover',{threadId:id,scope:'all-loaded-threads'})).status,409);
    const report=await(await post('diagnose',{threadId:id})).json();assert.equal(report.status,'observed');
    const response=await post('recover',{threadId:id,confirmation:report.confirmation,scope:'all-loaded-threads'});assert.equal(response.status,200);assert.equal((await response.json()).status,'queued');
  }finally{if(server)await new Promise(r=>server.close(r));await rm(home,{recursive:true,force:true});}
});

test('sidebar browser recovery targets one loaded idle thread, uses existing authorization and fences replay/backend changes',async()=>{
  const bridge=fixture();let status='ready';
  bridge.call=async(method,params)=>{bridge.calls.push({method,params});if(method==='mcpServerStatus/list')return {data:[{name:'node_repl',runtimeStatus:'connected',tools:{browser:{description:'Use cua.getTab for iab'}}}],nextCursor:null};return{threadId:params.threadId,revision:1,status:method==='thread/browser/reload'&&status==='ready'?'queued':status};};
  const health=new BrowserHealth(bridge);let report=await health.diagnose(id);
  assert.equal(report.status,'ready');
  const result=await health.recover({threadId:id,confirmation:report.confirmation});assert.equal(result.status,'queued');
  assert.deepEqual(bridge.calls.at(-1),{method:'thread/browser/reload',params:{threadId:id}});
  assert.equal((await health.diagnose(id)).status,'reconnecting');
  await assert.rejects(()=>health.recover({threadId:id,confirmation:report.confirmation}));
  for(const value of ['busy','unloaded','unconfigured']){status=value;report=await health.diagnose(id);assert.equal(report.status,value);assert.equal(report.confirmation,undefined);}
  status='ready';bridge.pid++;report=await health.diagnose(id);bridge.pid++;
  await assert.rejects(()=>health.recover({threadId:id,confirmation:report.confirmation}));
  assert.equal(bridge.calls.filter(x=>x.method==='config/mcpServer/reload').length,0);
});
test('failed browser diagnostics distinguish unavailable transport from unsupported API without exposing backend details',async()=>{
  const bridge=fixture();bridge.call=async()=>{throw new Error('secret Browser Use token');};
  const result=await new BrowserHealth(bridge).diagnose(id);assert.equal(result.status,'unavailable');assert.equal(result.confirmation,undefined);assert.doesNotMatch(JSON.stringify(result),/secret|token/);
  bridge.call=async()=>{throw new Error('unknown method thread/browser/read');};
  assert.equal((await new BrowserHealth(bridge).diagnose(id)).status,'unsupported');
});

test('browser diagnosis prefers modern host, distinguishes missing instructions and only retries real browser hosts',async()=>{
  const bridge=fixture();let node={name:'node_repl',runtimeStatus:'connected',tools:{js:{}}};let modern={name:'cua_repl',runtimeStatus:'disabled',tools:{}};
  bridge.call=async(method,params)=>method==='thread/browser/read'?{revision:1,threadId:params.threadId,status:'ready'}:{data:modern?[node,modern]:[node],nextCursor:null};
  const health=new BrowserHealth(bridge);let report=await health.diagnose(id);
  assert.equal(report.status,'staleConfiguration');assert.equal(report.connectionState,'disabled');assert.equal(report.confirmation,undefined);assert.equal(report.canRecover,false);
  modern=undefined;report=await health.diagnose(id);assert.equal(report.status,'instructionsMissing');assert.equal(report.confirmation,undefined);
  node={name:'node_repl',runtimeStatus:'failed',tools:{},toolsError:'secret token'};report=await health.diagnose(id);
  assert.equal(report.connectionState,'failed');assert.ok(report.confirmation);assert.doesNotMatch(JSON.stringify(report),/secret|token/);
  node={name:'node_repl',runtimeStatus:'connected',tools:{js:{description:'Use cua.getTab for iab'}}};report=await health.diagnose(id);
  assert.equal(report.status,'ready');assert.equal(report.canRecover,true);assert.equal(report.browserInstructionsAvailable,true);assert.equal(report.pageAccessVerified,false);
  node={name:'node_repl',runtimeStatus:'starting',tools:{}};report=await health.diagnose(id);assert.equal(report.status,'reconnecting');assert.equal(report.confirmation,undefined);
});
test('v2 repairable browser state permits one scoped repair and stays queued until independently observed',async()=>{
  const bridge=fixture();let native='repairable';bridge.call=async(method,params)=>{bridge.calls.push({method,params});if(method==='thread/browser/read')return{revision:2,threadId:params.threadId,status:native};if(method==='thread/browser/reload')return{revision:2,threadId:params.threadId,status:'queued'};return{data:[{name:'cua_repl',runtimeStatus:'disabled',tools:{}}],nextCursor:null};};
  const health=new BrowserHealth(bridge);const report=await health.diagnose(id);assert.equal(report.status,'repairable');assert.ok(report.confirmation);assert.equal(report.canRecover,true);
  const input={threadId:id,confirmation:report.confirmation};assert.equal((await health.recover(input)).status,'queued');await assert.rejects(()=>health.recover(input));
  assert.equal(bridge.calls.filter(x=>x.method==='thread/browser/reload').length,1);assert.equal(bridge.calls.filter(x=>x.method==='config/mcpServer/reload').length,0);
  native='disabled';const disabled=await health.diagnose(id);assert.equal(disabled.status,'disabled');assert.equal(disabled.confirmation,undefined);
});
test('published browser snapshot is used and re-registration is a distinct scoped action',async()=>{
  const bridge=fixture();bridge.call=async(method,params)=>{
    bridge.calls.push({method,params});
    if(method==='bridge/tools/capabilities')return{revision:1,serverStatusScope:'published-server'};
    if(method==='mcpServerStatus/list')return{data:[{name:'cua_repl',runtimeStatus:'connected',tools:{js:{description:'Use cua.getTab for iab'}}}],nextCursor:null};
    return{revision:3,threadId:params.threadId,status:method==='thread/browser/register'?'queued':'ready'};
  };
  const health=new BrowserHealth(bridge),report=await health.diagnose(id);
  assert.equal(report.catalogScope,'published-server');assert.equal(report.canRegister,true);
  assert.equal(bridge.calls.find(x=>x.method==='mcpServerStatus/list').params.serverName,'cua_repl');
  const request={threadId:id,confirmation:report.confirmation,register:true};
  assert.equal((await health.recover(request)).status,'queued');
  assert.deepEqual(bridge.calls.at(-1),{method:'thread/browser/register',params:{threadId:id}});
  await assert.rejects(()=>health.recover(request));
});
test('missing runtime status is unconfirmed rather than an endless reconnect, with v3 registration only',async()=>{
  const bridge=fixture();let revision=3;
  bridge.call=async(method,params)=>method==='thread/browser/read'?{revision,threadId:params.threadId,status:'ready'}:method==='bridge/tools/capabilities'?{revision:1}:{data:[{name:'cua_repl',runtimeStatus:null,tools:{}}],nextCursor:null};
  const health=new BrowserHealth(bridge);let report=await health.diagnose(id);
  assert.equal(report.status,'stateUnconfirmed');assert.equal(report.canRecover,false);assert.equal(report.canRegister,true);assert.ok(report.confirmation);
  await assert.rejects(()=>health.recover({threadId:id,confirmation:report.confirmation}));
  revision=2;report=await health.diagnose(id);assert.equal(report.canRegister,false);assert.equal(report.confirmation,undefined);
});
