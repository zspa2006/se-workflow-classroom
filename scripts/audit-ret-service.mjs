// Independent HTTP checks on a fresh instance of the generated server.
import {IsolatedWorkspaceExecutor} from '../lib/runtime/workspace-executor.mjs';
import {writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const exec=new IsolatedWorkspaceExecutor({rootDir:resolve(process.argv[2])});
const results=[], errors=[];
const identities={buyer:['BUYER','B001'],other:['BUYER','B002'],wh:['WAREHOUSE','U-WH01'],cs:['CS','U-CS01'],rc:['RECONCILE','U-RC01']};
const report={started:new Date().toISOString(),results,errors};
try {
  const srv=await exec.startServer({name:'audit',entryFile:'src/server.mjs',healthPath:'/health'});
  async function call(role,path,body,idem) {
    const h={'content-type':'application/json'};
    if(role) [h['X-Return-Role'],h['X-Buyer-Id']]=identities[role];
    if(idem)h['Idempotency-Key']=idem;
    const method=body?'POST':'GET';
    const resp=await fetch(srv.url+'/v1/returns'+path,{method,headers:h,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000)});
    const data=await resp.json();
    results.push({role:role||'anonymous',path,method,http:resp.status,status:data.status,version:data.version,
      returnId:data.returnId,amountFen:data.amountFen,records:Array.isArray(data)?data.length:undefined});
    return {http:resp.status,data};
  }
  const check=(name,pass)=>{if(!pass)errors.push(name)};
  const input={orderLineId:'L001',reasonCode:'DAMAGED'};
  check('missing identity', (await call(null,'',input,'bad-auth')).http===401);
  check('wrong role', (await call('wh','',input,'bad-role')).http===403);
  check('no accepted returns before apply',(await call('buyer','')).data.length===0);
  const all=await Promise.all(Array.from({length:20},()=>call('buyer','',input,'concurrent-apply')));
  const id=all[0].data.returnId;
  assert.ok(id && all.every(a=>a.http===201 && a.data.returnId===id),'concurrent application');
  check('one record after 20 submissions',(await call('buyer','')).data.length===1);
  check('idempotency conflict',(await call('buyer','',{...input,reasonCode:'UNWANTED'},'concurrent-apply')).http===409);
  check('duplicate line',(await call('buyer','',input,'second-key')).http===409);
  const d='/'+id;
  check('other buyer',(await call('other',d)).http===404);
  const read=async()=> (await call('buyer',d)).data;
  const pending=await read();
  check('valid order and amount',pending.amountFen===12900&&pending.status==='WAIT_INSPECTION');
  const inspection={eventId:'AUD-W',result:'FAIL',version:pending.version};
  check('warehouse accepts dispute',(await call('wh',d+'/inspection',inspection)).http===200);
  const review=await read();
  await call('wh',d+'/inspection',inspection);
  check('no duplicate inspection',review.status==='REVIEW'&&(await read()).version===review.version);
  const decision={eventId:'AUD-D',decision:'APPROVE',reason:'复核通过',version:review.version};
  check('stale version rejected',(await call('cs',d+'/decision',{...decision,eventId:'AUD-V',version:pending.version})).http===409);
  check('blank reason rejected',(await call('cs',d+'/decision',{...decision,eventId:'AUD-X',reason:'  '})).http>=400);
  check('approval',(await call('cs',d+'/decision',decision)).http===200);
  const hold=(await call('rc',d)).data;
  check('awaiting reconciliation',hold.status==='RECONCILE');
  const proof={version:hold.version,providerRef:'P001',evidenceRef:'E001'};
  await call('rc',d+'/reconcile',{...proof,providerRef:'WRONG'});
  const afterInvalid=await read();
  check('unknown receipt cannot complete refund',afterInvalid.status==='RECONCILE'&&afterInvalid.version===hold.version);
  check('valid reconciliation',(await call('rc',d+'/reconcile',proof)).http===200);
  const final=await read();
  await call('rc',d+'/reconcile',proof);
  const repeat=await read();
  check('terminal result stable',final.status==='REFUNDED'&&final.amountFen===12900&&repeat.status===final.status&&repeat.version===final.version);
} catch(e) {
  errors.push(e.message.slice(0,220));
} finally {
  await exec.stopAllServers();
  report.passed=errors.length===0;
  report.finished=new Date().toISOString();
  writeFileSync(process.argv[3],JSON.stringify(report,null,2));
  console.log('HTTP audit',results.length,'requests, failures',errors);
  if(errors.length)process.exitCode=1;
}
