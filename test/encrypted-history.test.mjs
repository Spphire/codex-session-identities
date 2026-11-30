import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {EncryptedHistoryIndex} from '../encrypted-history.mjs';
import {encryptedHistoryLabel,encryptedHistoryDetail} from '../public/encrypted-history.js';
import {panelServer} from '../server.mjs';

const id='01a1c007-7373-7a51-9d8f-01dd042c3700';
const record=item=>JSON.stringify({type:'response_item',payload:item})+'\n';
async function fixture(t,text,options){
  const home=await mkdtemp(join(tmpdir(),'identity-cipher-'));await mkdir(join(home,'sessions'));
  const path=join(home,'sessions','history.jsonl');await writeFile(path,text);
  const db=new DatabaseSync(join(home,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT,title TEXT,model_provider TEXT,model TEXT,cwd TEXT,updated_at INTEGER,archived INTEGER,rollout_path TEXT)');
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)').run(id,'Fixture','test','fixture',home,1,0,path);db.close();
  const index=new EncryptedHistoryIndex(home,options);t.after(async()=>{index.close();await rm(home,{recursive:true,force:true});});
  return {home,path,index,sessions:[{id,updatedAt:1}]};
}
async function settled(index){for(let i=0;i<200;i++){if(!index.running&&!index.queue.length)return;await new Promise(r=>setTimeout(r,5));}throw new Error('Scan deadline');}

test('read-only inventory counts distinct ciphertext, nested compaction and encrypted arguments without returning content',async t=>{
  const reasoning={type:'reasoning',id:'rs',encrypted_content:'PRIVATE_REASONING'};
  const f=await fixture(t,record(reasoning)+record(reasoning)+record({item:{type:'function_call',encrypted_function_args:['PRIVATE_ARGS','PRIVATE_ARGS']}})+JSON.stringify({type:'compacted',payload:{replacement_history:[{type:'context_compaction',encrypted_content:'PRIVATE_CHECKPOINT'}]}})+'\n'+JSON.stringify({type:'event_msg',payload:{item:{type:'reasoning',encrypted_content:'DO_NOT_DOUBLE_COUNT'}}})+'\n');
  const before=await readFile(f.path),dbBefore=await readFile(join(f.home,'state_5.sqlite'));
  f.index.schedule(f.sessions);await settled(f.index);
  const result=f.index.view(id);assert.equal(result.status,'ready');
  assert.deepEqual(result.counts,{reasoning:1,compaction:1,toolArguments:1,other:0});
  assert.equal(result.historicalOnly,true);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|CHECKPOINT|encrypted_content|rs|history.jsonl/);
  assert.deepEqual(await readFile(f.path),before);assert.deepEqual(await readFile(join(f.home,'state_5.sqlite')),dbBefore);
});
test('malformed, unfinished and oversized histories remain partial rather than clean',async t=>{
  for(const text of ['broken\n','{"type":',' '.repeat(100)+'\n']){
    const f=await fixture(t,text,{maxLine:20});f.index.schedule(f.sessions);await settled(f.index);assert.equal(f.index.view(id).status,'partial');
  }
  const f=await fixture(t,record({type:'reasoning',encrypted_content:'a'}).repeat(2000),{maxBytes:100});
  f.index.schedule(f.sessions);await settled(f.index);assert.equal(f.index.view(id).status,'partial');
});
test('manual rescan refreshes an appended file even when catalog timestamp has not advanced',async t=>{
  const f=await fixture(t,record({type:'message',role:'user',content:[]}));
  f.index.schedule(f.sessions);await settled(f.index);assert.equal(f.index.view(id).counts.reasoning,0);
  await appendFile(f.path,record({type:'reasoning',encrypted_content:'new'}));
  f.index.rescan(id);await settled(f.index);assert.equal(f.index.view(id).counts.reasoning,1);
});
test('missing and outside-root files are unavailable and never treated as no ciphertext',async t=>{
  const f=await fixture(t,'');
  const outside=join(tmpdir(),'identity-outside-'+Date.now()+'.jsonl');await writeFile(outside,'secret');t.after(()=>rm(outside,{force:true}));
  await assert.rejects(()=>f.index.scan(outside),/Outside history root/);
  await rm(f.path);f.index.schedule(f.sessions);await settled(f.index);assert.equal(f.index.view(id).status,'unavailable');assert.equal(f.index.view(id).reason,'history_missing');
});
test('HTTP ships both new UI modules, protects rescan, and never returns the history path',async t=>{
  const f=await fixture(t,record({type:'reasoning',encrypted_content:'PRIVATE_HTTP_CIPHER'}));
  const server=panelServer({codexDirectory:f.home,switcherDirectory:join(f.home,'identity-switcher')});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`,headers={'X-Codex-Identity-Access':server.identityAccessToken};
  for(const asset of ['/encrypted-history.js','/identity-status.js'])assert.equal((await fetch(base+asset)).status,200);
  assert.equal((await fetch(base+'/api/encrypted-history/rescan',{method:'POST'})).status,401);
  assert.equal((await fetch(base+'/api/encrypted-history/rescan',{method:'POST',headers,body:'{}'})).status,403);
  assert.equal((await fetch(base+'/api/encrypted-history/rescan',{method:'POST',headers:{...headers,Origin:base,'Content-Type':'application/json'},body:JSON.stringify({threadId:id})})).status,202);
  let value;for(let i=0;i<100;i++){value=await(await fetch(base+'/api/state',{headers})).json();if(value.sessions[0].encryptedHistory.status==='ready')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(value.sessions[0].encryptedHistory.counts.reasoning,1);assert.doesNotMatch(JSON.stringify(value),/PRIVATE_HTTP_CIPHER|history.jsonl/);
});
test('labels distinguish historical ciphertext, incomplete checks and unavailable information',()=>{
  assert.match(encryptedHistoryLabel({status:'partial',counts:{reasoning:0}}),/部分检查/);
  assert.match(encryptedHistoryLabel({status:'ready',counts:{compaction:2}}),/密文压缩 2/);
  assert.match(encryptedHistoryDetail({counts:{reasoning:3,compaction:2}}),/不代表当前请求或跨身份兼容性/);
  assert.match(encryptedHistoryLabel(),/未检查/);
});
