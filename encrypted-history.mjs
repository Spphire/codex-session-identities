import {DatabaseSync} from 'node:sqlite';
import {createReadStream} from 'node:fs';
import {stat,realpath} from 'node:fs/promises';
import {join,relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';

const counts=()=>({reasoning:0,compaction:0,toolArguments:0,other:0});
const unknown=()=>({status:'unknown',counts:counts(),historicalOnly:true});
const inside=(root,path)=>{const rel=relative(root,path);return rel!==''&&!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..\\')&&!rel.startsWith('../');};

// Read-only inventory of the catalog's current rollout. It is not the live model
// window and cannot prove ciphertext compatibility or absence in paginated storage.
export class EncryptedHistoryIndex {
  constructor(home,{maxBytes=256*1024*1024,maxLine=8*1024*1024,maxRecords=300000,timeoutMs=10000}={}){
    this.home=home;this.limits={maxBytes,maxLine,maxRecords,timeoutMs};this.entries=new Map();this.queue=[];this.running=false;this.closed=false;this.stream=null;
  }
  view(id){const value=this.entries.get(id)?.value;return value?structuredClone(value):unknown();}
  rescan(id){const entry=this.entries.get(id);if(entry){const next={...entry,value:{...unknown(),status:'pending'}};this.entries.set(id,next);this.queue.unshift([id,next]);void this.pump();}}
  schedule(sessions){
    if(this.closed)return;
    let db,paths;
    try{
      db=new DatabaseSync(join(this.home,'state_5.sqlite'),{readOnly:true});db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500');
      if(!db.prepare('PRAGMA table_info(threads)').all().some(c=>c.name==='rollout_path'))return;
      paths=new Map(db.prepare('SELECT id,rollout_path FROM threads').all().map(row=>[row.id,row.rollout_path]));
    }catch{return;}finally{db?.close();}
    const live=new Set(sessions.map(s=>s.id));
    for(const id of this.entries.keys())if(!live.has(id))this.entries.delete(id);
    for(const session of sessions){
      const path=paths.get(session.id);if(typeof path!=='string'||!path.endsWith('.jsonl'))continue;
      const old=this.entries.get(session.id);
      const revision=JSON.stringify([path,session.updatedAt]);
      if(old?.revision===revision)continue;
      const entry={path,revision,value:{...unknown(),status:'pending'}};
      this.entries.set(session.id,entry);this.queue.push([session.id,entry]);
    }
    void this.pump();
  }
  async pump(){
    if(this.running||this.closed)return;this.running=true;
    try{while(this.queue.length&&!this.closed){
      const [id,entry]=this.queue.shift();if(this.entries.get(id)!==entry)continue;
      entry.value={...unknown(),status:'scanning'};
      try{entry.value=await this.scan(entry.path);}catch(error){entry.value={...unknown(),status:'unavailable',reason:error.code==='ENOENT'?'history_missing':error.code==='OUTSIDE_HISTORY_ROOT'?'outside_home':'read_failed'};}
    }}finally{this.running=false;}
  }
  async scan(path){
    const root=await realpath(this.home),file=await realpath(path);
    if(!inside(root,file))throw Object.assign(new Error('Outside history root'),{code:'OUTSIDE_HISTORY_ROOT'});
    const before=await stat(file),result={status:'ready',counts:counts(),historicalOnly:true,checkedAt:new Date().toISOString(),records:0};
    const seen=new Set();let malformed=false,overlong=false,buffer='',skipping=false,bytes=0;
    const inspect=item=>{
      if(!item||typeof item!=='object')return;
      if(item.item&&typeof item.item==='object')item=item.item;
      const add=(cipher,kind)=>{
        if(typeof cipher!=='string'||!cipher.length)return;
        const key=createHash('sha256').update(kind).update('\0').update(cipher).digest('hex');
        if(!seen.has(key)){seen.add(key);result.counts[kind]++;}
      };
      const kind=item.type==='reasoning'?'reasoning':['compaction','context_compaction','compaction_summary'].includes(item.type)?'compaction':'other';
      add(item.encrypted_content,kind);
      if(Array.isArray(item.encrypted_function_args))for(const cipher of item.encrypted_function_args)add(cipher,'toolArguments');
      else if(item.encrypted_function_args!=null)malformed=true;
    };
    const line=text=>{
      if(!text.trim())return;result.records++;
      try{
        const record=JSON.parse(text);
        if(record.type==='response_item')inspect(record.payload);
        if(record.type==='compacted'&&Array.isArray(record.payload?.replacement_history))record.payload.replacement_history.forEach(inspect);
      }catch{malformed=true;}
    };
    this.stream=createReadStream(file,{encoding:'utf8',highWaterMark:64*1024});
    let timedOut=false;const timer=setTimeout(()=>{timedOut=true;this.stream?.destroy();},this.limits.timeoutMs);timer.unref();
    try{for await(const chunk of this.stream){
      bytes+=Buffer.byteLength(chunk);if(this.closed||bytes>this.limits.maxBytes||result.records>this.limits.maxRecords){result.status='partial';break;}
      buffer+=chunk;let end;
      while((end=buffer.indexOf('\n'))!==-1){
        const text=buffer.slice(0,end);buffer=buffer.slice(end+1);
        if(!skipping){if(text.length<=this.limits.maxLine)line(text);else overlong=true;}
        skipping=false;
      }
      if(buffer.length>this.limits.maxLine){buffer='';skipping=true;overlong=true;}
    }
      // Do not parse an unfinished tail: an active writer may complete it later.
      if(buffer.length||skipping||timedOut||malformed||overlong)result.status='partial';
    }catch(error){if(!timedOut&&!this.closed)throw error;result.status='partial';}
    finally{clearTimeout(timer);this.stream?.destroy();this.stream=null;}
    const after=await stat(file);
    if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)result.status='partial';
    return result;
  }
  close(){this.closed=true;this.queue=[];this.stream?.destroy();}
}
