// Export only synthetic RET-001 reconciliation facts. The tested server runs
// in a child with the same environment filtering used by the workbench.
import {IsolatedWorkspaceExecutor} from '../lib/runtime/workspace-executor.mjs';
import {sourceDigest} from '../lib/runtime/load-evidence.mjs';
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const ex=new IsolatedWorkspaceExecutor({rootDir:resolve(process.argv[2])});
const sha=await sourceDigest(ex);
const script=String.raw`
import {createServer} from './src/server.mjs';
import assert from 'node:assert/strict';
const srv=createServer();
await new Promise(r=>srv.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+srv.address().port+'/v1/returns';
const requests=[];
try{
  async function call(role,path,body,expected=200){
    const method=body?'POST':'GET';
    const headers={'content-type':'application/json','X-Return-Role':role,'X-Buyer-Id':'B001'};
    if(!path&&body)headers['Idempotency-Key']='apply-evidence';
    const r=await fetch(base+path,{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(4000)});
    const data=await r.json();
    requests.push({method,path:'/v1/returns'+path,role,http:r.status,version:data.version,status:data.status,verified:data.verified});
    assert.equal(r.status,expected);
    return data;
  }
  const original=await call('BUYER','',{orderLineId:'L001',reasonCode:'DAMAGED'},201);
  const id=original.returnId,d='/'+id;
  const inspection=await call('BUYER',d);
  const review=await call('WAREHOUSE',d+'/inspection',{eventId:'ev-warehouse-ledger',result:'FAIL',version:inspection.version});
  const approved=await call('CS',d+'/decision',{eventId:'ev-service-ledger',decision:'APPROVE',reason:'验货争议复核通过',version:review.version});
  assert.equal(approved.status,'APPROVED');
  const pending=await call('RECONCILE',d);
  const body={version:pending.version,providerRef:'P001',evidenceRef:'E001'};
  await call('RECONCILE',d+'/reconcile',{...body,providerRef:'INVALID'});
  assert.equal((await call('BUYER',d)).status,'RECONCILE');
  assert((await call('RECONCILE',d+'/reconcile',body)).verified);
  await call('RECONCILE',d+'/reconcile',body,409);
  const end=await call('BUYER',d);
  assert.equal(end.status,'REFUNDED');
  const {store,channel}=srv;
  const refund=store.refunds.get(id),line=channel.ledger.get(id);
  assert.equal(store.refunds.size,1);
  assert.equal(channel.ledger.size,1);
  assert.equal(line.amountFen,12900);assert.equal(refund.amountFen,end.amountFen);
  assert.equal(line.providerRef,refund.providerRef);assert.equal(line.providerRef,'P001');
  assert.equal(refund.attempts,1);
  const events=store.audit.map(({returnId,role,atMs,from,to,reason,requestId,evidenceRef})=>
    ({returnId,role,atMs,from,to,reason,requestId,evidenceRef}));
  const fact={id,amountFen:end.amountFen,status:end.status,submitted:refund.attempts,
    channelEntries:channel.ledger.size,refundEntries:store.refunds.size,providerRef:line.providerRef,evidenceRef:end.evidenceRef};
  console.log(JSON.stringify({requests,events,fact}));
}finally{srv.closeAllConnections();srv.close();}
`;
const response=await ex.runCommand('node',['--input-type=module','-e',script],{timeoutMs:20000});
assert.equal(response.exitCode,0,response.stderr.slice(-550));
const result=JSON.parse(response.stdout);
assert.equal(sha,await sourceDigest(ex));
await writeFile(process.argv[3],JSON.stringify({at:new Date().toISOString(),sourceSha256:sha,...result},null,2));
console.log(result.fact,result.events.length);
