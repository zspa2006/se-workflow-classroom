'use strict';
const {mayShowRefundSuccess}=require('../contracts/returnDomainContract');
async function getReturn({store,identity,returnId}) {
  if(!identity?.userId)return {status:401};
  if(!identity.roles?.includes('BUYER'))return {status:403};
  const r=await store.getReturnById(returnId);
  if(!r||r.buyerId!==identity.userId)return {status:404};
  const {status,version,amountFen,updatedAt,nextAction,policyVersion,eligibilityPolicyVersion,eligibilityReasonCode}=r;
  const f=store.getRefund(returnId);
  const refundConfirmed=!!(mayShowRefundSuccess(status,r.refundConfirmed===true)&&r.providerRef&&f?.state==='SUCCESS'&&
    f.providerRef===r.providerRef&&f.amountFen===amountFen);
  return {status:200,body:{returnId,status,version,amountFen,updatedAt,nextAction:status==='REFUNDED'&&!refundConfirmed?'WAIT_REFUND':nextAction,refundConfirmed,policyVersion:policyVersion||null,eligibilityPolicyVersion:eligibilityPolicyVersion||null,eligibilityReasonCode:eligibilityReasonCode||null}};
}
module.exports={getReturn};
