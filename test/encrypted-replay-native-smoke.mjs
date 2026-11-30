// Real native identity RPC and request construction, loopback model responses.
// Ciphertext is synthetic here; real-provider verification is a separate check.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {StdioClient} from '../stdio-client.mjs';
const executable=resolve(process.argv[2]),mode=process.argv[3]??'paginated';
assert.ok(['legacy','paginated'].includes(mode));
const home=await mkdtemp(join(tmpdir(),'encrypted-replay-native-')),requests=[];
let rpc,threadId,sequence=0;
const cipherA={type:'reasoning',id:'rs_source_a',summary:[{type:'summary_text',text:'Visible summary: remember nonce 42.'}],encrypted_content:'SYNTHETIC_CIPHER_A'};
const cipherB={type:'reasoning',id:'rs_source_b',summary:[{type:'summary_text',text:'Visible summary from B.'}],encrypted_content:'SYNTHETIC_CIPHER_B'};
const server=createServer(async(req,res)=>{
  if(req.method!=='POST'||!req.url.endsWith('/responses')){res.writeHead(404);res.end('{}');return;}
  let raw='';for await(const chunk of req)raw+=chunk;
  const body=JSON.parse(raw),owner=req.headers.authorization==='Bearer synthetic-a'?'a':req.headers.authorization==='Bearer synthetic-b'?'b':'unknown';
  const record={owner,input:body.input};requests.push(record);sequence++;
  const reasoning=sequence===1?cipherA:sequence===3?cipherB:null;
  const item={type:'message',id:`msg_${sequence}`,role:'assistant',status:'completed',content:[{type:'output_text',text:'Nonce 42. OK'}]};
  const checkpoint=JSON.stringify(body.input.filter(i=>i.type==='message'&&i.role==='user').at(-1)).includes('SEED_OPAQUE_CHECKPOINT')?{type:'compaction',id:'cmp_opaque',encrypted_content:'SYNTHETIC_OPAQUE_CHECKPOINT'}:null;
  const output=[...(reasoning?[reasoning]:[]),...(checkpoint?[checkpoint]:[]),item],id=`resp_${sequence}`;
  const events=[{type:'response.created',response:{id,status:'in_progress'}},...output.map((item,output_index)=>({type:'response.output_item.done',output_index,item})),{type:'response.completed',response:{id,status:'completed',output,usage:{input_tokens:20,output_tokens:10,total_tokens:30}}}];
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
});
const env={...process.env,CODEX_HOME:home,CODEX_SQLITE_HOME:home,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',RUST_MIN_STACK:'33554432'};
for(const key of Object.keys(env))if(/TOKEN|API_KEY|PASSWORD|SECRET/i.test(key))delete env[key];
const connect=async()=>{rpc=new StdioClient(executable,['--listen','stdio://'],{env,cwd:home});await rpc.initialize('encrypted_history_boundary_validation');};
async function turn(text){
  const n=requests.length;
  const started=await rpc.call('turn/start',{threadId,input:[{type:'text',text}]});let event;
  for(const deadline=Date.now()+30000;Date.now()<deadline;){
    event=rpc.events.find(e=>e.method==='turn/completed'&&e.params?.turn?.id===started.turn.id);if(event)break;
    await new Promise(r=>setTimeout(r,25));
  }
  assert.equal(event?.params.turn.status,'completed',JSON.stringify(event?.params.turn.error));
  assert.equal(requests.length,n+1);return requests.at(-1);
}
async function change(identity){const current=await rpc.call('thread/identity/read',{threadId});const next=await rpc.call('thread/identity/set',{threadId,identityId:identity,expectedRevision:current.revision});assert.equal(next.identityId,identity);assert.equal(next.verified,true);}
const has=(request,cipher)=>request.input.some(item=>item.id===cipher.id&&item.encrypted_content===cipher.encrypted_content);
try{
  server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(home,'config.toml'),`model="gpt-5.1-codex"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="${base}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`);
  for(const identity of ['a','b']){const dir=join(home,'session-identities','profiles',identity);await mkdir(dir,{recursive:true});await writeFile(join(dir,'profile.json'),JSON.stringify({kind:'api',providerId:`identity_${identity}`,provider:{name:identity,base_url:base,wire_api:'responses',requires_openai_auth:false,supports_websockets:false,experimental_bearer_token:`synthetic-${identity}`}}));}
  await connect();threadId=(await rpc.call('thread/start',{cwd:home,approvalPolicy:'never',sandbox:'read-only',historyMode:mode})).thread.id;
  await change('a');assert.equal((await turn('Remember nonce 42.')).owner,'a');
  const same=await turn('Repeat the nonce.');assert.equal(same.owner,'a');assert.ok(has(same,cipherA),'Same-origin ciphertext must remain intact');
  await change('b');const cross=await turn('Continue using the visible history.');assert.equal(cross.owner,'b');assert.ok(!has(cross,cipherA));assert.ok(JSON.stringify(cross.input).includes('Visible summary: remember nonce 42.'));
  // A process restart must restore exactly the same boundary from disk.
  await rpc.close();await connect();await rpc.call('thread/resume',{threadId,excludeTurns:true});
  const resumed=await turn('Continue after backend restart.');assert.equal(resumed.owner,'b');assert.ok(!has(resumed,cipherA));assert.ok(has(resumed,cipherB));
  const fork=(await rpc.call('thread/fork',{threadId,excludeTurns:true})).thread.id;
  const root=threadId;threadId=fork;
  const forked=await turn('Continue inherited context.');assert.equal(forked.owner,'b');assert.ok(!has(forked,cipherA));assert.ok(has(forked,cipherB));threadId=root;
  await change('a');const returned=await turn('Continue after returning to source identity.');assert.equal(returned.owner,'a');assert.ok(has(returned,cipherA));assert.ok(!has(returned,cipherB));
  const binding=JSON.parse(await readFile(join(home,'session-identities','bindings',threadId+'.json'),'utf8'));assert.ok(!('replayPolicy' in binding),'Legacy binding schema must stay readable');
  threadId=(await rpc.call('thread/start',{cwd:home,approvalPolicy:'never',sandbox:'read-only',historyMode:mode})).thread.id;
  await change('a');await turn('SEED_OPAQUE_CHECKPOINT');
  for(const method of ['thread/identity/set','thread/identity/forceSet']){
    await assert.rejects(()=>rpc.call(method,{threadId,identityId:'b',expectedRevision:1}),/encrypted_history_requires_handoff/);
    const unchanged=await rpc.call('thread/identity/read',{threadId});assert.equal(unchanged.identityId,'a');assert.equal(unchanged.revision,1);
  }
  await rpc.call('thread/unsubscribe',{threadId});
  await assert.rejects(()=>rpc.call('thread/identity/set',{threadId,identityId:'b',expectedRevision:1}),/encrypted_history_requires_handoff/);
  let reviewedHandoffContinued=false;
  if(process.env.VERIFY_CONTEXT_HANDOFF==='1'){
    await rpc.call('thread/resume',{threadId,excludeTurns:true});
    const preview=await rpc.call('thread/identity/handoffRead',{threadId});assert.equal(preview.opaqueCompactions,1);assert.equal(preview.identityRevision,1);
    await turn('New visible context after preview.');
    await assert.rejects(()=>rpc.call('thread/identity/set',{threadId,identityId:'b',expectedRevision:1,contextHandoff:{contextDigest:preview.contextDigest,summary:'Reviewed handoff'}}),/encrypted_history_context_changed/);
    assert.equal((await rpc.call('thread/identity/read',{threadId})).revision,1);
    const fresh=await rpc.call('thread/identity/handoffRead',{threadId});
    const summary='Reviewed handoff: project nonce 42; source file notes.md; continue the current task and verify uncertain details.';
    const switched=await rpc.call('thread/identity/set',{threadId,identityId:'b',expectedRevision:1,contextHandoff:{contextDigest:fresh.contextDigest,summary}});
    assert.equal(switched.verified,true);assert.equal(switched.identityId,'b');
    const continued=await turn('Continue after the reviewed context handoff.');
    assert.equal(continued.owner,'b');assert.ok(JSON.stringify(continued.input).includes(summary));assert.ok(!JSON.stringify(continued.input).includes('SYNTHETIC_OPAQUE_CHECKPOINT'));
    assert.ok(JSON.stringify(continued.input).includes('New visible context after preview.'));
    await rpc.close();await connect();await rpc.call('thread/resume',{threadId,excludeTurns:true});
    const restored=await turn('Continue the reviewed handoff after backend restart.');assert.equal(restored.owner,'b');assert.ok(JSON.stringify(restored.input).includes(summary));assert.ok(!JSON.stringify(restored.input).includes('SYNTHETIC_OPAQUE_CHECKPOINT'));
    const handoffRoot=threadId;threadId=(await rpc.call('thread/fork',{threadId,excludeTurns:true})).thread.id;
    const forkedHandoff=await turn('Continue reviewed handoff in an independent fork.');assert.equal(forkedHandoff.owner,'b');assert.ok(JSON.stringify(forkedHandoff.input).includes(summary));assert.ok(!JSON.stringify(forkedHandoff.input).includes('SYNTHETIC_OPAQUE_CHECKPOINT'));threadId=handoffRoot;
    assert.equal((await rpc.call('thread/identity/read',{threadId:root})).identityId,'a');
    await change('a');
    const originalAgain=await turn('Return to the known original checkpoint identity.');
    assert.equal(originalAgain.owner,'a');
    assert.ok(originalAgain.input.some(i=>i.id==='cmp_opaque'&&i.encrypted_content==='SYNTHETIC_OPAQUE_CHECKPOINT'),'reviewed handoff must not destroy original checkpoint history');
    reviewedHandoffContinued=true;
  }
  console.log(JSON.stringify({passed:true,reviewedHandoffContinued,historyMode:mode,nativeBackend:true,modelRequests:requests.length,externalModelRequests:0,sameOriginPreserved:true,crossIdentityContinued:true,restartContinued:true,forkContinued:true,returnToOriginPreserved:true,opaqueCheckpointBlocked:true,forceBlockedWithoutMutation:true,unloadedCheckpointBlocked:true,actualRequestCredentialsChecked:true,ciphertext:'synthetic'}));
}finally{await rpc?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(home,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
