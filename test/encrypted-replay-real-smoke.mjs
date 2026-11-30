// Explicit opt-in: three small real model requests in a temporary CODEX_HOME.
// Run on the account owner's machine. Secrets never enter reports or stdout.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {request as httpsRequest,Agent} from 'node:https';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {gunzipSync,inflateSync,zstdDecompressSync} from 'node:zlib';
import {StdioClient} from '../stdio-client.mjs';
const [installation,backend,sourceRef,targetRef,model,reportPath]=process.argv.slice(2);
assert.ok(reportPath,'Pass installation backend sourceId|auto targetId model reportPath');
const config=JSON.parse(await readFile(join(installation,'runtime-config.json'),'utf8'));
const root=join(config.codexHome,'session-identities','profiles'),profiles=[];
for(const id of await readdir(root))profiles.push({id,...JSON.parse(await readFile(join(root,id,'profile.json'),'utf8'))});
const hostAuthBytes=await readFile(join(config.codexHome,'auth.json'));
const hostAuth=JSON.parse(hostAuthBytes);
const source=sourceRef==='auto'?profiles.find(p=>p.kind==='chatgpt-system'&&p.accountId===hostAuth.tokens?.account_id):profiles.find(p=>p.id===sourceRef);
const target=profiles.find(p=>p.id===targetRef);assert.ok(source&&target,'Selected profiles unavailable');
const home=await mkdtemp(join(tmpdir(),'encrypted-replay-real-'));
const servers=[],secrets=[],authOriginals=new Map(),requests=[],outputs=new Map(),pending=new Set();
const agent=new Agent({keepAlive:false,proxyEnv:{...process.env,HTTP_PROXY:config.networkProxyUrl??process.env.HTTP_PROXY,HTTPS_PROXY:config.networkProxyUrl??process.env.HTTPS_PROXY,NO_PROXY:'127.0.0.1,localhost'}});
const hash=value=>createHash('sha256').update(value).digest('hex');
const report={passed:false,isolatedHome:true,realProviderRequests:true,checks:[],productionChatsModified:false};let rpc;
const save=()=>writeFile(resolve(reportPath),JSON.stringify(report,null,2));
function inspectOutput(item,role,record){
  if(!item||typeof item.encrypted_content!=='string'||!item.encrypted_content)return;
  const key=hash(item.encrypted_content);if(!outputs.has(key)){outputs.set(key,{role,type:item.type,id:item.id});record.encryptedOutputs++;}
}
try{
  await writeFile(join(home,'config.toml'),`model="${model}"\nmodel_provider="openai"\nmodel_reasoning_effort="low"\n[features]\napps=false\n`);
  // Auth manager requires a host login for system profiles; omit refresh secrets.
  if(hostAuth.auth_mode==='chatgpt')await writeFile(join(home,'auth.json'),JSON.stringify({...hostAuth,tokens:{...hostAuth.tokens,refresh_token:''}}),{mode:0o600});
  for(const [role,p] of [['source',source],['target',target]]){
    const upstream=new URL(p.provider.base_url);assert.equal(upstream.protocol,'https:');let expected;
    if(p.kind.startsWith('chatgpt')){
      const authPath=join(p.kind==='chatgpt-system'?config.codexHome:join(root,p.id),'auth.json');
      const bytes=await readFile(authPath),auth=JSON.parse(bytes);authOriginals.set(authPath,hash(bytes));expected=auth.tokens.access_token;
      if(p.kind==='chatgpt'){const directory=join(home,'session-identities','profiles',p.id);await mkdir(directory,{recursive:true});await writeFile(join(directory,'auth.json'),JSON.stringify({...auth,tokens:{...auth.tokens,refresh_token:''}}),{mode:0o600});}
    }else{
      const helper=p.provider.auth;assert.ok(helper?.command,'Credential helper missing');const result=spawnSync(helper.command,helper.args??[],{windowsHide:true,encoding:'utf8'});assert.equal(result.status,0,'Credential helper failed');
      expected=result.stdout.trim();try{const parsed=JSON.parse(expected);expected=parsed.token??parsed.api_key??parsed.access_token??expected;}catch{}
    }
    secrets.push(expected);
    const relay=createServer(async(req,res)=>{
      try{
        const chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks);let body={};
        try{const encoding=req.headers['content-encoding'];const decoded=encoding==='gzip'?gunzipSync(raw):encoding==='deflate'?inflateSync(raw):encoding==='zstd'?zstdDecompressSync(raw):raw;body=JSON.parse(decoded.toString('utf8'));}catch{}
        const modelRequest=req.method==='POST'&&req.url.includes('/responses');
        const input=body.input??[];const inputEncrypted=input.filter(item=>typeof item.encrypted_content==='string'&&item.encrypted_content);
        const record={role,modelRequest,requestInspectable:Array.isArray(body.input),credentialMatched:req.headers.authorization===`Bearer ${expected}`,accountHeaderMatched:!p.kind.startsWith('chatgpt')||req.headers['chatgpt-account-id']===p.accountId,encryptedInputCount:inputEncrypted.length,foreignCipherCount:inputEncrypted.filter(item=>{const origin=outputs.get(hash(item.encrypted_content));return origin&&origin.role!==role;}).length,encryptedOutputs:0};requests.push(record);
        const address=new URL(upstream.href.replace(/\/$/,'')+req.url);
        const forwarded=httpsRequest(address,{agent,method:req.method,headers:{...req.headers,host:address.host,'accept-encoding':'identity'}},response=>{
          record.httpStatus=response.statusCode;res.writeHead(response.statusCode,response.headers);let buffer='';
          response.on('data',chunk=>{
            if(!response.headers['content-encoding']){
              buffer+=chunk.toString('utf8');let end;
              while((end=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,end).trim();buffer=buffer.slice(end+1);if(line.startsWith('data:'))try{const e=JSON.parse(line.slice(5).trim());if(e.type==='response.output_item.done')inspectOutput(e.item,role,record);if(e.type==='response.completed')for(const item of e.response?.output??[])inspectOutput(item,role,record);}catch{}}
              if(buffer.length>8*1024*1024)buffer='';
            }
          });response.pipe(res);
        });
        pending.add(forwarded);forwarded.once('close',()=>pending.delete(forwarded));res.once('close',()=>forwarded.destroy());
        forwarded.setTimeout(60000,()=>forwarded.destroy());forwarded.on('error',()=>{record.transportFailed=true;if(!res.headersSent)res.writeHead(502);res.end();});forwarded.end(raw);
      }catch{res.writeHead(502);res.end();}
    });relay.listen(0,'127.0.0.1');await once(relay,'listening');servers.push(relay);
    const directory=join(home,'session-identities','profiles',p.id);await mkdir(directory,{recursive:true});
    const copy={...p,model,provider:{...p.provider,base_url:`http://127.0.0.1:${relay.address().port}`,supports_websockets:false}};delete copy.id;
    await writeFile(join(directory,'profile.json'),JSON.stringify(copy));
  }
  const env={...process.env,CODEX_HOME:home,CODEX_SQLITE_HOME:home,HTTP_PROXY:config.networkProxyUrl??process.env.HTTP_PROXY,HTTPS_PROXY:config.networkProxyUrl??process.env.HTTPS_PROXY,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',RUST_MIN_STACK:'33554432'};
  for(const key of Object.keys(env))if(/TOKEN|API_KEY|PASSWORD|SECRET/i.test(key))delete env[key];
  rpc=new StdioClient(resolve(backend),['--listen','stdio://'],{cwd:home,env});await rpc.initialize('real_encrypted_replay_verification');
  const {thread}=await rpc.call('thread/start',{cwd:home,model,approvalPolicy:'never',sandbox:'read-only',historyMode:'paginated'});
  for(const [role,p,prompt] of [['source',source,'Calculate 17 times 19 privately. Remember code 7L3Q. Reply exactly 7L3Q. Do not use any tools.'],['target',target,'What code did I give earlier? Reply exactly that code. Do not use tools.'],['source',source,'What code did I give earlier? Reply exactly that code. Do not use tools.']]){
    const before=await rpc.call('thread/identity/read',{threadId:thread.id});const state=await rpc.call('thread/identity/set',{threadId:thread.id,identityId:p.id,expectedRevision:before.revision},90000);assert.equal(state.verified,true);
    const offset=requests.length,started=await rpc.call('turn/start',{threadId:thread.id,model,effort:'low',input:[{type:'text',text:prompt}]});let finished;
    for(const deadline=Date.now()+90000;Date.now()<deadline;){finished=rpc.events.find(e=>e.method==='turn/completed'&&e.params?.turn?.id===started.turn.id)?.params.turn;if(finished)break;await new Promise(r=>setTimeout(r,100));}
    const snapshot=await rpc.call('thread/read',{threadId:thread.id,includeTurns:true});const turn=snapshot.thread.turns.find(t=>t.id===started.turn.id)??finished;
    const text=(turn?.items??[]).filter(i=>i.type==='agentMessage').map(i=>i.text).join('\n');
    const network=requests.slice(offset).filter(r=>r.modelRequest);const check={role,status:finished?.status,replyMatches:text.trim()==='7L3Q',requests:network};report.checks.push(check);await save();console.log(JSON.stringify(check));
    assert.equal(finished?.status,'completed',finished?.error?.message??'Turn incomplete');assert.ok(check.replyMatches,'Context continuity reply did not match');assert.ok(network.length);assert.ok(network.every(r=>r.requestInspectable&&r.credentialMatched&&r.accountHeaderMatched&&r.role===role&&r.foreignCipherCount===0));assert.ok(network.some(r=>r.httpStatus===200));
    if(report.checks.length===1)assert.ok(outputs.size>0,'Source service returned no observable ciphertext; cannot claim encrypted-history validation');
  }
  for(const [path,before] of authOriginals)assert.equal(hash(await readFile(path)),before,'Production auth changed');
  assert.equal(hash(await readFile(join(config.codexHome,'auth.json'))),hash(hostAuthBytes));
  report.passed=true;report.productionAuthUnchanged=true;report.realEncryptedOutputs=outputs.size;await save();
}catch(error){report.error=secrets.reduce((s,key)=>key?s.replaceAll(key,'[REDACTED]'):s,String(error.message)).slice(0,1500);report.requests=requests;await save();console.error(JSON.stringify({passed:false,error:report.error}));process.exitCode=1;}
finally{await rpc?.close();for(const r of pending)r.destroy();agent.destroy();for(const server of servers){server.closeAllConnections();await new Promise(r=>server.close(r));}await rm(home,{recursive:true,force:true,maxRetries:20,retryDelay:100});}
