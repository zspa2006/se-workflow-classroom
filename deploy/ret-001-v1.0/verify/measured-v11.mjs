import fs from 'node:fs';
import {resolve,dirname} from 'node:path';
import assert from 'node:assert/strict';
import {parseDesignSpec,freezeContract} from '../../../lib/orchestration/contract-freeze.mjs';
import {runMeasuredLoad,verifyLoadEvidence,loadContract} from '../../../lib/runtime/load-evidence.mjs';
import {parseLoadTarget} from '../../../lib/runtime/load-check.mjs';
import {browserRequirements} from '../../../lib/runtime/browser-flow.mjs';
import {fixture,fixed} from './fixture-v11.mjs';

const dir='evidence/v11';
fs.mkdirSync(dir,{recursive:true});
const spec=fs.readFileSync('tests/RET-001-v1.1.md','utf8');
const frozen=freezeContract(parseDesignSpec(spec));
const {apis,dependencyGraph}=frozen;
const target=parseLoadTarget(spec);
const contract=loadContract(spec,apis,JSON.parse(fs.readFileSync('tests/load-request.json','utf8')));
assert.equal(frozen.specId,'RET-001');
assert.equal(frozen.specVersion,'v1.1');
assert.equal(frozen.testMatrix.length,12);
assert.equal(apis.length,6);
assert.deepEqual(dependencyGraph.M2,{hard:[],contract:['M1']});
assert.deepEqual(dependencyGraph.M5,{hard:[],contract:['M1','M3','M4']});
assert.deepEqual(dependencyGraph.M6.hard,['M4','M5']);
assert.deepEqual(browserRequirements(spec,apis),{flow:true,display:'129.00',inject:true});
assert.deepEqual(target,{clients:20,durationMs:600000,p95Ms:500});
assert.deepEqual(contract,{method:'POST',path:'/v1/returns',idPath:'returnId',status:201});
fs.writeFileSync(dir+'/frozen-contract.json',JSON.stringify(frozen,null,2));

// Use the workbench verifier on the actual application with isolated evidence paths.
const executor={
  listFiles:()=>['package.json','package-lock.json',...['src','tests'].flatMap(d=>
    fs.readdirSync(d,{recursive:true}).map(f=>d+'/'+f.replaceAll('\\','/')).filter(f=>fs.statSync(f).isFile()))].sort(),
  resolveSafePath:file=>({fullPath:resolve(file)}),
  readFileSafe:file=>fs.readFileSync(file.startsWith('tests/')?file:dir+'/'+file,'utf8'),
  writeFileSafe(file,contents){
    const path=dir+'/'+file;
    fs.mkdirSync(dirname(path),{recursive:true});
    fs.writeFileSync(path,contents);
  },
};
if(process.argv.includes('--check')) {
  const report=JSON.parse(executor.readFileSafe('docs/load-report.json'));
  assert.deepEqual(report.contract,contract);
  console.log(await verifyLoadEvidence(executor,target,report));
} else {
  const buyers=Array.from({length:target.clients},(_,i)=>'LOAD-BUYER-'+(i+1));
  const {srv,ok}=await fixture({extraBuyers:buyers});
  try {
    const headers=[];
    for(const [i,buyerId] of buyers.entries()){
      const orderLineId='LOAD-'+(i+1);
      srv.store.base.orderLines.set(orderLineId,{orderLineId,buyerId,signedAt:fixed,returnable:true,amountFen:12900});
      const {token}=await ok(null,'/v1/demo/session',{accountId:buyerId});
      headers.push({Authorization:'Bearer '+token});
    }
    const report=await runMeasuredLoad({executor,url:srv.baseUrl,spec,apis,
      headersForClient:client=>headers[client-1],progress:console.log});
    assert.equal(srv.store.base.returnsById.size,target.clients);
    assert.equal(srv.store.events.length,target.clients);
    console.log(await verifyLoadEvidence(executor,target,report));
  } finally {await srv.close();}
}
