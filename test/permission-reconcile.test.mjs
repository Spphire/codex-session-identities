import test from 'node:test';
import assert from 'node:assert/strict';
import reconcile from '../permission-reconcile.cjs';
import control from '../execution-policy.cjs';
const original={thread:{id:'fixture',turns:[{id:'keep-history'}]},sandbox:{type:'readOnly'},approvalPolicy:'on-request'};
test('loaded resume updates settings and verifies backend before reporting permissions',async()=>{
  const calls=[];
  const result=await reconcile.reconcileResume(original,{mode:'yolo',approvalPolicy:'never',sandboxMode:'danger-full-access'},async(method,params)=>{
    calls.push({method,params});return method==='thread/resume'?{thread:{id:'fixture'},sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'}:{};
  },control.applyPolicy);
  assert.equal(calls[0].method,'thread/settings/update');
  assert.deepEqual(calls[0].params,{threadId:'fixture',permissions:':danger-full-access',approvalPolicy:'never'});
  assert.equal(calls[1].method,'thread/resume');assert.equal(result.thread,original.thread);
  assert.equal(result.sandbox.type,'dangerFullAccess');assert.equal(original.sandbox.type,'readOnly');
});
test('rejection and unchanged settings cannot be reported as full access',async()=>{
  await assert.rejects(()=>reconcile.reconcileResume(original,{mode:'yolo',approvalPolicy:'never',sandboxMode:'danger-full-access'},async()=>{throw new Error('Organization policy rejected');},control.applyPolicy),/Organization/);
  await assert.rejects(()=>reconcile.reconcileResume(original,{mode:'yolo',approvalPolicy:'never',sandboxMode:'danger-full-access'},async()=>original,control.applyPolicy),/not confirmed/);
});
