import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {StdioClient} from './stdio-client.mjs';
export async function attachedThreadProbe(executable, parentDirectory=tmpdir()) {
executable=resolve(executable);
const home=await mkdtemp(join(parentDirectory,'attached-side-chats-')),requests=[];let rpc,seq=0;
const server=createServer(async(req,res)=>{
 if(req.method!=='POST'||!req.url.endsWith('/responses')){res.writeHead(404);res.end('{}');return;}
 let raw='';for await(const chunk of req)raw+=chunk;requests.push({authorization:req.headers.authorization,input:JSON.parse(raw).input});
 const id=`resp_${++seq}`,item={type:'message',id:`msg_${seq}`,role:'assistant',status:'completed',content:[{type:'output_text',text:'Remember nonce 42.'}]};
 const events=[{type:'response.created',response:{id,status:'in_progress'}},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}];
 res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
});
const env={...process.env,CODEX_HOME:home,CODEX_SQLITE_HOME:home,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',RUST_MIN_STACK:'33554432'};
for(const k of Object.keys(env))if(/TOKEN|API_KEY|PASSWORD|SECRET/i.test(k))delete env[k];
const connect=async()=>{rpc=new StdioClient(executable,['--listen','stdio://'],{env,cwd:home});await rpc.initialize('attached_side_chat_validation');};
async function turn(threadId,text){const started=await rpc.call('turn/start',{threadId,input:[{type:'text',text}]});let event;for(const deadline=Date.now()+30000;Date.now()<deadline;){event=rpc.events.find(e=>e.method==='turn/completed'&&e.params?.turn?.id===started.turn.id);if(event)break;await new Promise(r=>setTimeout(r,25));}assert.equal(event?.params.turn.status,'completed',JSON.stringify(event?.params.turn.error));return requests.at(-1);}
async function list(params={}){return rpc.call('thread/list',{modelProviders:[],sourceKinds:[],limit:100,...params});}
async function change(threadId,identityId){const current=await rpc.call('thread/identity/read',{threadId});return rpc.call('thread/identity/set',{threadId,identityId,expectedRevision:current.revision});}
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}/v1`;
 await writeFile(join(home,'config.toml'),`model="gpt-5.1-codex"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="${base}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`);
 for(const identity of ['a','b']){const dir=join(home,'session-identities','profiles',identity);await mkdir(dir,{recursive:true});await writeFile(join(dir,'profile.json'),JSON.stringify({kind:'api',providerId:`identity_${identity}`,provider:{name:identity,base_url:base,wire_api:'responses',requires_openai_auth:false,supports_websockets:false,experimental_bearer_token:`synthetic-${identity}`}}));}
 await connect();
 const parent=(await rpc.call('thread/start',{cwd:home,approvalPolicy:'never',sandbox:'read-only',historyMode:'paginated'})).thread.id;
 await change(parent,'a');await turn(parent,'Remember nonce 42.');
 const forked=await rpc.call('thread/fork',{threadId:parent,attachToSource:true,excludeTurns:true});
 const side=forked.thread.id;assert.equal(forked.thread.attachedToThreadId,parent);
 assert.equal((await rpc.call('thread/read',{threadId:side,includeTurns:false})).thread.attachedToThreadId,parent);
 assert.equal((await rpc.call('thread/resume',{threadId:side,excludeTurns:true})).thread.attachedToThreadId,parent);
 assert.equal((await rpc.call('thread/identity/read',{threadId:side})).identityId,'a');
 assert.ok(!(await list()).data.some(t=>t.id===side),'attached child hidden from ordinary list before its first turn');
 assert.ok((await list({attachedToThreadId:parent})).data.some(t=>t.id===side),'attached child discoverable before its first turn');
 await rpc.call('thread/name/set',{threadId:side,name:'Attached nonce validation'});
 const normal=(await rpc.call('thread/fork',{threadId:parent,excludeTurns:true})).thread.id;
 await turn(normal,'ordinary fork');assert.ok((await list()).data.some(t=>t.id===normal));
 const side2=(await rpc.call('thread/fork',{threadId:parent,attachToSource:true,excludeTurns:true})).thread.id;
 let cursor,ids=[];do{const page=await list({attachedToThreadId:parent,limit:1,...(cursor?{cursor}:{})});ids.push(...page.data.map(t=>t.id));cursor=page.nextCursor;}while(cursor);
 assert.deepEqual(new Set(ids),new Set([side,side2]));assert.equal(ids.length,2);
 const firstPage=await list({attachedToThreadId:parent,limit:1});const secondPage=await list({attachedToThreadId:parent,limit:1,cursor:firstPage.nextCursor});
 assert.ok((await list({attachedToThreadId:parent,limit:1,cursor:secondPage.backwardsCursor,sortDirection:'asc'})).data.some(t=>t.id===firstPage.data[0].id));
 assert.ok((await list({attachedToThreadId:parent})).data.every(t=>t.attachedToThreadId===parent));
 assert.deepEqual((await list({attachedToThreadId:parent,excludedThreadIds:[side]})).data.map(t=>t.id),[side2]);
 assert.ok(!(await list({searchTerm:'Attached nonce validation'})).data.some(t=>t.id===side));
 assert.ok((await list({searchTerm:'Attached nonce validation',includeAttachedThreads:true})).data.some(t=>t.id===side));
 for(const bad of [{ephemeral:true},{deferGoalContinuation:true}])await assert.rejects(()=>rpc.call('thread/fork',{threadId:parent,attachToSource:true,...bad}),/attach|persist|paginated/i);
 await assert.rejects(()=>list({attachedToThreadId:parent,parentThreadId:parent}),/cannot be combined/);
 await assert.rejects(()=>rpc.call('thread/delete',{threadId:parent}),/attached side chats/);
 assert.ok((await rpc.call('thread/read',{threadId:parent,includeTurns:false})).thread.id);
 await change(parent,'b');assert.equal((await rpc.call('thread/identity/read',{threadId:side})).identityId,'a');
 assert.equal((await turn(side,'Continue nonce 42.')).authorization,'Bearer synthetic-a');
 await change(side,'b');assert.equal((await rpc.call('thread/identity/read',{threadId:side2})).identityId,'a');
 await rpc.close();await connect();assert.equal((await rpc.call('thread/resume',{threadId:side,excludeTurns:true})).thread.attachedToThreadId,parent);
 const continued=await turn(side,'Continue after backend restart.');assert.equal(continued.authorization,'Bearer synthetic-b');assert.ok(JSON.stringify(continued.input).includes('Remember nonce 42.'));
 assert.ok(!(await list()).data.some(t=>t.id===side));assert.equal((await list({attachedToThreadId:parent})).data.length,2);
 await rpc.close();
 const db=new DatabaseSync(join(home,'state_5.sqlite'));assert.throws(()=>db.prepare('DELETE FROM threads WHERE id=?').run(parent),/delete attached side chats/);let cols=db.prepare('PRAGMA table_info(threads)').all();if(!cols.some(c=>c.name==='attached_thread_parent_id'))db.exec('ALTER TABLE threads ADD COLUMN attached_thread_parent_id TEXT');
 db.prepare('UPDATE threads SET attached_thread_parent_id=? WHERE id=?').run(parent,normal);db.close();
 await connect();assert.ok(!(await list()).data.some(t=>t.id===normal),'canonical official relation respected');assert.equal((await list({attachedToThreadId:parent})).data.length,3);
 const canonicalSide=(await rpc.call('thread/fork',{threadId:parent,attachToSource:true,excludeTurns:true})).thread.id;
 const view=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true});assert.equal(view.prepare('SELECT attached_thread_parent_id p FROM threads WHERE id=?').get(canonicalSide).p,parent);view.close();
 for(const id of [side,side2,normal,canonicalSide])await rpc.call('thread/delete',{threadId:id});
 await rpc.call('thread/delete',{threadId:parent});assert.equal((await list({attachedToThreadId:parent})).data.length,0);
 const legacy=(await rpc.call('thread/start',{cwd:home,approvalPolicy:'never',sandbox:'read-only',historyMode:'legacy'})).thread.id;
 await turn(legacy,'Legacy source seed');
 await assert.rejects(()=>rpc.call('thread/fork',{threadId:legacy,attachToSource:true}),/paginated/);
 return {passed:true,nativeBackend:true,hiddenFromOrdinaryList:true,listedBeforeFirstTurn:true,pagination:true,titleSearch:true,independentIdentities:true,restartContinued:true,parentDeletionProtected:true,canonicalColumnCompatible:true,legacyRejected:true,externalModelRequests:0,modelRequests:requests.length};
}finally{await rpc?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(home,{recursive:true,force:true,maxRetries:20,retryDelay:100});}

}
