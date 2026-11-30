import test from 'node:test';
import assert from 'node:assert/strict';
import {ComputeUseHealth} from '../compute-use-health.mjs';

const threadId='01a16269-6419-7f33-9843-93c35da768cb';
function fixture(status='failed'){
  const bridge={pid:7,calls:[],connect:async()=>({connected:true,pid:7}),status(){return {connected:true,pid:this.pid}},call:async(method,params)=>{bridge.calls.push({method,params});if(method==='bridge/tools/capabilities')return {revision:1};if(method==='mcpServerStatus/list')return {data:[{name:'cua_repl',runtimeStatus:status,tools:status==='connected'?{computer:{}}:{},toolsError:status==='failed'?'disconnected':undefined}],nextCursor:null};return {};}};
  return bridge;
}

test('compute-use diagnosis offers a fenced recovery ticket for dropped cua_repl',async()=>{
  const bridge=fixture();const health=new ComputeUseHealth(bridge);const report=await health.diagnose(threadId);
  assert.equal(report.status,'failed');assert.ok(report.confirmation);assert.equal(report.servers[0].name,'cua_repl');
  const result=await health.recover({threadId,confirmation:report.confirmation});
  assert.equal(result.status,'queued');assert.equal(bridge.calls.at(-1).method,'mcpServerStatus/list');
  assert.equal(bridge.calls.filter(x=>x.method==='config/mcpServer/reload').length,1);
  await assert.rejects(()=>health.recover({threadId,confirmation:report.confirmation}));
});

test('compute-use diagnosis distinguishes a connected host from a dropped host',async()=>{
  const bridge=fixture('connected');const report=await new ComputeUseHealth(bridge).diagnose(threadId);
  assert.equal(report.status,'ready');assert.equal(report.confirmation!==undefined,true);
});
