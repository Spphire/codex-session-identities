'use strict';
const fs=require('node:fs/promises');
function createBridgeLog(file,{maxBytes=5*1024*1024,maxQueuedBytes=512*1024,intervalMs=100}={}){
  let queue=[],queued=0,dropped=0,bytes=null,running=null,closed=false;
  async function flush(){
    if(running){await running;if(queue.length)return flush();return;}
    if(!queue.length)return;
    const batch=queue.join('');queue=[];queued=0;
    running=(async()=>{
      if(bytes===null)bytes=await fs.stat(file).then(s=>s.size).catch(()=>0);
      if(bytes+Buffer.byteLength(batch)>maxBytes){await fs.rm(file+'.previous',{force:true});await fs.rename(file,file+'.previous').catch(e=>{if(e.code!=='ENOENT')throw e;});bytes=0;}
      await fs.appendFile(file,batch);bytes+=Buffer.byteLength(batch);
    })().catch(()=>{dropped++;}).finally(()=>{running=null;});
    await running;
  }
  const timer=setInterval(()=>void flush(),intervalMs);timer.unref();
  return {write(record){if(closed)return;const line=JSON.stringify(record)+'\n',size=Buffer.byteLength(line);if(queued+size>maxQueuedBytes){dropped++;return;}queue.push(line);queued+=size;},
    stats(){return {queuedBytes:queued,dropped};},flush,
    async close(){closed=true;clearInterval(timer);await flush();}};
}
module.exports={createBridgeLog};
