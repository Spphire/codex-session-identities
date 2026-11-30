import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import logging from '../bridge-log.cjs';
test('diagnostics are bounded, ordered and rotated',async()=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-log-'));const file=join(root,'test.jsonl');
  const log=logging.createBridgeLog(file,{maxBytes:80,maxQueuedBytes:80,intervalMs:60000});
  try{
    log.write({event:'one'});log.write({event:'two'});log.write({tooLarge:'x'.repeat(100)});
    assert.equal(log.stats().dropped,1);await log.flush();
    assert.deepEqual((await readFile(file,'utf8')).trim().split('\n').map(JSON.parse).map(x=>x.event),['one','two']);
    log.write({event:'three',extra:'x'.repeat(40)});await log.close();
    assert.match(await readFile(file+'.previous','utf8'),/one/);assert.match(await readFile(file,'utf8'),/three/);
  }finally{await log.close();await rm(root,{recursive:true,force:true});}
});
