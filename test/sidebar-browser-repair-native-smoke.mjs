import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {copyBridgeFixture} from './support/bridge-fixture.mjs';
import {StdioClient} from '../stdio-client.mjs';
import {BridgeClient} from '../bridge-client.mjs';
import {BrowserHealth} from '../browser-health.mjs';

const installation=process.argv[2],backend=process.argv[3];
assert.ok(installation&&backend,'installation and candidate backend are required');
const root=await mkdtemp(join(process.env.BROWSER_REPAIR_REPORT_ROOT??process.cwd(),'native-browser-repair-'));
const home=join(root,'home');await mkdir(home);await copyBridgeFixture(root,[]);
await writeFile(join(root,'runtime-config.json'),JSON.stringify({appServerExe:backend}));
const fixture=join(home,'fixture.cjs');
await writeFile(fixture,`require('node:readline').createInterface({input:process.stdin}).on('line',s=>{const v=JSON.parse(s);if(v.id==null)return;let result={};if(v.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'browser-repair-fixture',version:'1'}};if(v.method==='tools/list')result={tools:[{name:'js',description:'Use cua.getTab for iab',inputSchema:{type:'object',properties:{}}}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:v.id,result})+'\\n');});`);
const requests=[];
const model=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;requests.push(JSON.parse(raw));
  const item={id:'msg_fixture',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'OK'}]};
  const events=[{type:'response.created',response:{id:'resp_fixture',status:'in_progress'}},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}];
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
});model.listen(0,'127.0.0.1');await once(model,'listening');
let config=`model="gpt-5.1-codex"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Isolated fixture"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n[mcp_servers.cua_repl]\ncommand=${JSON.stringify(process.execPath)}\nargs=[${JSON.stringify(fixture)}]\n[mcp_servers.cua_repl.env]\nBROWSER_USE_AVAILABLE_BACKENDS="iab"\nCUA_REPL_ENABLED_SURFACES="browser"\n`;
const productionExposure=process.env.BROWSER_REPAIR_PRODUCTION_EXPOSURE==='1';
if(productionExposure){
  const installed=JSON.parse(await readFile(join(installation,'runtime-config.json'),'utf8'));
  const cache=JSON.parse(await readFile(join(installed.codexHome,'models_cache.json'),'utf8'));
  const selected=cache.models.find(m=>m.slug==='gpt-6.1-sol');assert.ok(selected);
  const catalog=join(home,'models.json');await writeFile(catalog,JSON.stringify({models:[selected]}));
  config='model_catalog_json='+JSON.stringify(catalog)+'\n'+config.replace('gpt-5.1-codex','gpt-6.1-sol').replace('[mcp_servers.cua_repl]\n','[mcp_servers.cua_repl]\nomit_tools_from=["code_mode","deferred"]\n');
}
await writeFile(join(home,'config.toml'),config);
const env={...process.env,CODEX_HOME:home,CODEX_SQLITE_HOME:home};
for(const key of Object.keys(env))if(/TOKEN|API_KEY|PASSWORD|SECRET/.test(key))delete env[key];
const rpc=new StdioClient(process.execPath,[join(root,'runtime-bridge.cjs'),'app-server','--analytics-default-enabled'],{cwd:home,env});
const bridge=new BridgeClient(home),health=new BrowserHealth(bridge);
const register=process.env.BROWSER_REREGISTER==='1';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let result;
try{
  await rpc.initialize('isolated_browser_repair_validation');
  const startedMetadata=new Map();
  const start=async override=>{const response=await rpc.call('thread/start',{cwd:home,approvalPolicy:'never',sandbox:'read-only',config:override});startedMetadata.set(response.thread.id,response);return response.thread;};
  const fallback={'mcp_servers.cua_repl':{command:'C:\\Program Files\\WindowsApps\\fixture\\ChatGPT.exe',enabled:false}};
  const target=await start(fallback),sibling=await start(fallback);
  const explicit=await start({'mcp_servers.cua_repl.enabled':false});
  assert.equal((await rpc.call('thread/browser/read',{threadId:explicit.id})).status,'disabled');
  assert.equal((await rpc.call('thread/browser/reload',{threadId:explicit.id})).status,'disabled');
  if(register)assert.equal((await rpc.call('thread/browser/register',{threadId:explicit.id})).status,'disabled');
  let report=await health.diagnose(target.id);assert.equal(report.status,'repairable',JSON.stringify(report));
  assert.equal(report.connectionState,'disabled');assert.ok(report.confirmation);
  const metadataBefore=startedMetadata.get(target.id);
  assert.equal((await health.recover({threadId:target.id,confirmation:report.confirmation,register})).status,'queued');
  for(let i=0;i<100;i++){
    const p=await bridge.call('mcpServerStatus/list',{threadId:target.id,serverName:'cua_repl',detail:'toolsAndAuthOnly',limit:100,cursor:null});
    if(p.data.some(s=>s.name==='cua_repl'&&s.runtimeStatus==='connected'&&s.tools?.js))break;
    if(i===99)throw Error('repaired browser host did not connect');await sleep(100);
  }
  for(let i=0;i<100;i++){report=await health.diagnose(target.id);if(report.status==='ready')break;await sleep(100);}
  assert.equal(report.status,'ready',JSON.stringify(report));assert.equal(report.browserInstructionsAvailable,true);assert.equal(report.pageAccessVerified,false);
  const {turn}=await rpc.call('turn/start',{threadId:target.id,input:[{type:'text',text:'Reply OK; isolated browser repair verification.'}]});
  let completed;
  for(let i=0;i<200;i++){completed=rpc.events.find(e=>e.method==='turn/completed'&&e.params?.turn?.id===turn.id);if(completed)break;await sleep(100);}
  assert.equal(completed?.params?.turn?.status,'completed',JSON.stringify(completed));
  const request=requests.at(-1),visibleTools=request?.tools??request?.input?.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools)??[];
  await writeFile(join(root,'model-tool-exposure.json'),JSON.stringify({keys:Object.keys(request??{}),tools:visibleTools,turnMetadata:request?.turn_metadata},null,2));
  assert.ok(visibleTools.find(t=>t.type==='namespace'&&t.name==='mcp__cua_repl')?.tools.some(t=>t.name==='js'),'next model request must include the repaired browser tool');
  assert.equal((await rpc.call('thread/browser/read',{threadId:sibling.id})).status,'repairable','sibling must remain untouched');
  assert.equal(await readFile(join(home,'config.toml'),'utf8'),config,'global config must remain untouched');
  const metadataAfter=await rpc.call('thread/resume',{threadId:target.id,excludeTurns:true});
  for(const key of ['model','modelProvider','approvalPolicy','sandbox'])assert.deepEqual(metadataAfter[key],metadataBefore[key],key+' changed');
  if(register){
    const oldRuntime='C:/Users/fixture/AppData/Local/OpenAI/Codex/runtimes/cua_node/obsolete/bin/';
    const stale=await start({'mcp_servers.cua_repl':{enabled:true,command:oldRuntime+'node.exe',args:[oldRuntime+'node_modules/@oai/cua-repl/bin/cua-repl.mjs'],env:{BROWSER_USE_AVAILABLE_BACKENDS:'iab',CUA_REPL_ENABLED_SURFACES:'browser'}}});
    assert.equal((await rpc.call('thread/browser/register',{threadId:stale.id})).status,'queued');
    let refreshed=false;
    for(let i=0;i<100;i++){
      const snapshot=await bridge.call('mcpServerStatus/list',{threadId:stale.id,serverName:'cua_repl',detail:'toolsAndAuthOnly',limit:100,cursor:null});
      if(snapshot.data.some(s=>s.runtimeStatus==='connected'&&s.tools?.js)){refreshed=true;break;}await sleep(100);
    }
    assert.equal(refreshed,true,'old Desktop runtime registration must be replaced by current host config');
  }
  // A later ordinary refresh must not resurrect the removed session fallback.
  await bridge.call('config/mcpServer/reload',{},20000);
  assert.equal((await rpc.call('thread/browser/read',{threadId:target.id})).status,'ready');
  await writeFile(join(home,'config.toml'),config.replace('CUA_REPL_ENABLED_SURFACES="browser"','CUA_REPL_ENABLED_SURFACES="computer"'));
  const computerOnly=await start(fallback);
  assert.equal((await rpc.call('thread/browser/read',{threadId:computerOnly.id})).status,'disabled','computer-only capability cannot authorize browser recovery');
  const deny=config.replace('[mcp_servers.cua_repl]\n','[mcp_servers.cua_repl]\nenabled=false\n');
  await writeFile(join(home,'config.toml'),deny);
  const revoked=await start(fallback);
  assert.equal((await rpc.call('thread/browser/read',{threadId:revoked.id})).status,'disabled','global disable must not be bypassed');
  result={passed:true,productionExposure,register,staleRuntimeRegistrationRefreshed:register,transientFallbackRepaired:true,explicitDisablePreserved:true,globalDisablePreserved:true,computerOnlyPreserved:true,siblingUntouched:true,ordinaryRefreshStable:true,nextModelRequestHasBrowserTool:true,modelRequests:requests.length,externalModelRequests:0,pageAccessVerified:false,reportDirectory:root};
}catch(error){result={passed:false,error:error.message,reportDirectory:root};process.exitCode=1;}
finally{bridge.close();await rpc.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));}
await writeFile(join(root,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
