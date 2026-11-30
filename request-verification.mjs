// Evidence is scoped to one live runtime, binding revision and model-producing turn.
// A successful identity RPC alone never proves the next model request works.
export class RequestVerification {
  constructor(bridge,store){this.bridge=bridge;this.store=store;this.turns=new Map();this.latest=new Map();this.results=new Map();this.closed=false;}
  snapshot(threadId){
    const state=this.store.read(threadId),runtime=this.bridge.status();
    if(!runtime.connected||state.pending||state.runtimeId!==`runtime-${runtime.pid}`||!state.appliedIdentityId)return null;
    return {threadId,runtimePid:runtime.pid,revision:state.appliedRevision,identityId:state.appliedIdentityId};
  }
  key(snapshot){return JSON.stringify(snapshot);}
  view(threadId){
    const snapshot=this.snapshot(threadId);
    return snapshot?this.results.get(this.key(snapshot))??{status:'unverified'}:{status:'unverified'};
  }
  async handle(event){
    if(this.closed)return;
    const {threadId,turnId:explicitTurn,turn}=event.params??{},turnId=explicitTurn??turn?.id;
    if(typeof threadId!=='string'||typeof turnId!=='string')return;
    const key=JSON.stringify([threadId,turnId]);
    if(event.method==='turn/started'){
      const snapshot=this.snapshot(threadId);if(!snapshot)return;
      if(this.turns.size>=1000)this.turns.delete(this.turns.keys().next().value);
      const record={snapshot,observed:false,native:null};this.turns.set(key,record);
      if(this.latest.size>=1000)this.latest.delete(this.latest.keys().next().value);
      this.latest.set(threadId,turnId);
      record.native=this.bridge.call('thread/identity/read',{threadId},5000,snapshot.runtimePid).catch(()=>null);
      return;
    }
    const record=this.turns.get(key);if(!record)return;
    if(event.method==='bridge/inference/observed'){record.observed=true;return;}
    if(event.method!=='turn/completed')return;
    this.turns.delete(key);
    const native=await record.native;
    if(this.closed||!native?.verified||native.identityId!==record.snapshot.identityId)return;
    const current=await this.bridge.call('thread/identity/read',{threadId},5000,record.snapshot.runtimePid).catch(()=>null);
    if(this.closed||this.latest.get(threadId)!==turnId||!current?.verified||current.identityId!==native.identityId||current.revision!==native.revision||this.key(this.snapshot(threadId))!==this.key(record.snapshot))return;
    let result;
    if(turn?.status==='completed'&&record.observed&&!turn.error)result={status:'succeeded',turnId};
    else if(turn?.status==='failed'||turn?.error){
      const encrypted=/invalid_encrypted_content|reasoning hydration failed|encrypted content.*could not be verified/i.test(turn.error?.message??'');
      result={status:'failed',turnId,code:encrypted?'encrypted_history_incompatible':'model_request_failed'};
    }
    if(result){
      // Keep the latest outcome only; never retain model text, prompts or credentials.
      if(this.results.size>=1000)this.results.delete(this.results.keys().next().value);
      this.results.set(this.key(record.snapshot),result);
    }
  }
  close(){this.closed=true;this.turns.clear();this.latest.clear();this.results.clear();}
}
