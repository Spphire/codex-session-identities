'use strict';
function observedPermissions(result){
  const sandbox=result?.sandboxPolicy??result?.sandbox;
  if(!sandbox?.type || result?.approvalPolicy==null)return null;
  return {approvalPolicy:result.approvalPolicy,sandboxType:sandbox.type};
}
function matchesPolicy(actual,desired){
  return Boolean(actual&&desired&&actual.approvalPolicy===desired.approvalPolicy && actual.sandboxType===(desired.mode==='yolo'?'dangerFullAccess':'workspaceWrite'));
}
// Resume is a rejoin, not a settings update, for a thread already loaded by
// Desktop/goal recovery. Its overrides may be deliberately ignored upstream.
async function reconcileResume(result,desired,call,applyPolicy){
  const actual=observedPermissions(result);
  if(!actual || matchesPolicy(actual,desired) || !result.thread?.id)return result;
  const threadId=result.thread.id;
  const update=applyPolicy({method:'thread/settings/update',params:{threadId}},desired);
  await call(update.method,update.params);
  const verified=await call('thread/resume',{threadId,excludeTurns:true});
  if(!matchesPolicy(observedPermissions(verified),desired))throw new Error('Backend has not confirmed the requested permissions');
  // Preserve the original history page. Only use fields actually returned by
  // the backend; never relabel a read-only response as full access.
  return {...result,approvalPolicy:verified.approvalPolicy,sandbox:verified.sandbox};
}
module.exports={observedPermissions,matchesPolicy,reconcileResume};
