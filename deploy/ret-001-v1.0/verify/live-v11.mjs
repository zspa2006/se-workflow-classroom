import assert from 'node:assert/strict';
import fs from 'node:fs';
import {chromium} from 'playwright-core';
import {fixture, P, D, apply, fixed, receipt} from './fixture-v11.mjs';
import {missingAccessChecks} from '../../../lib/runtime/browser-flow.mjs';
import {parseDesignSpec} from '../../../lib/orchestration/contract-freeze.mjs';

const root='evidence/v11/';
fs.mkdirSync(root,{recursive:true});
const spec=fs.readFileSync('tests/RET-001-v1.1.md','utf8');
const log={cases:[],history:[]};
const save=()=>fs.writeFileSync(root+'live.json',JSON.stringify(log,null,2));
const pass=(id,actual)=>{log.cases.push({id,actual});save();console.log(id,actual)};
const inspect={version:2,eventId:'W1',result:'PASS'};
const decide={decision:'APPROVE',reason:'破损属实',version:3};
const events=s=>s.store.events.filter(e=>e.returnId==='R001' && e.eventType==='RETURN_ELIGIBILITY_CHECK_REQUESTED').length;
async function scenario(fn) {
  const test=await fixture();
  try {await fn(test);}
  finally {log.history.push(...test.history);save();await test.srv.close();}
}
await scenario(async({ok,req,srv})=>{
  const copies=await Promise.all(Array.from({length:20},()=>ok('buyer',P,apply,'apply')));
  assert.ok(copies.every(x=>x.returnId==='R001'));
  assert.equal(srv.store.base.returnsById.size,1);
  assert.equal(events(srv),1);
  assert.equal((await ok('buyer',D)).status,'WAIT_INSPECTION');
  pass('AC-01',{parallel:copies.length,applications:1,initialEvents:events(srv)});
  const access=await Promise.all([
    req('buyer',P,{...apply,reasonCode:'UNWANTED'},'apply'),req('buyer',P,apply,'new'),
    req('other',P,apply,'other'),req('other',D),req(null,D),req('buyer',D+'/inspection',inspect),
    req('wh',P+'?status=REVIEW'),req('cs',D+'/reconcile',receipt),req('other',P+'?status=WAIT_INSPECTION'),
    req('buyer',P,{...apply,amountFen:1},'bad'),
  ]);
  assert.deepEqual(access.map(x=>x.code).slice(0,9),[409,409,404,404,401,403,403,403,200]);
  assert.ok([400,422].includes(access[9].code));
  assert.equal(access[8].data.items.length,0);
  for(const r of access.slice(2,4)) assert.doesNotMatch(JSON.stringify(r.data),/L001|12900|R001/);
  pass('AC-02',{http:access.map(x=>x.code),hidden:true});
});
await scenario(async({ok,srv})=>{
  const reference=Date.parse(fixed);
  const cases=[
    ['168h',604800000,true,'ELIGIBLE'],['168h+1ms',604800001,true,'OUT_OF_WINDOW'],
    ['unsigned',null,true,'NOT_SIGNED'],['future',-1,true,'BEFORE_SIGNATURE'],
    ['final-sale',0,false,'PRODUCT_NOT_RETURNABLE'],['exact',0,true,'ELIGIBLE'],
  ];
  const reasons=[];
  for(const [orderLineId,age,returnable,expected] of cases){
    const signedAt=age===null?null:new Date(reference-age).toISOString();
    srv.store.base.orderLines.set(orderLineId,{orderLineId,buyerId:'BUYER-1',amountFen:12900,returnable,signedAt});
    const item=await ok('buyer',P,{orderLineId,reasonCode:'UNWANTED'},orderLineId);
    const view=await ok('buyer',P+'/'+item.returnId);
    assert.equal(view.eligibilityReasonCode,expected);
    assert.equal(view.status,expected==='ELIGIBLE'?'WAIT_INSPECTION':'REJECTED');
    assert.equal(srv.store.getRefund(item.returnId),null);
    if(view.status==='REJECTED') reasons.push(view.reason);
  }
  assert.equal(new Set(reasons).size,4);
  pass('AC-03',{boundary:'168h',accepted:true,oneMsOver:false});
  pass('AC-04',{reasons,refunds:srv.store.listRefunds().length});
});
await scenario(async({seed,req,ok,srv})=>{
  await seed('warehouse');
  const fail={...inspect,result:'FAIL',evidenceRef:'private-evidence-123'};
  const a=await ok('wh',D+'/inspection',fail);
  const b=await ok('wh',D+'/inspection',fail);
  assert.equal(a.version,3);assert.equal(b.version,3);
  assert.equal((await req('wh',D+'/inspection',{...inspect,eventId:'W2'})).code,409);
  const queue=await ok('cs',P+'?status=REVIEW');
  assert.equal(queue.items[0].evidenceRef,'***');
  for(const decision of ['APPROVE','REJECT']){
    assert.equal((await req('cs',D+'/decision',{...decide,decision,reason:'  '})).code,422);
  }
  const rejected=await ok('cs',D+'/decision',{...decide,decision:'REJECT',reason:'证据不足'});
  assert.equal(rejected.status,'REJECTED');
  assert.equal((await req('cs',D+'/decision',decide)).code,409);
  const late=await ok('wh',D+'/inspection',{...inspect,eventId:'W-late',version:4});
  assert.equal(late.version,4);assert.equal(late.status,'REJECTED');
  assert.ok(srv.store.audits.get('R001').some(row=>row.lateEvent));
  pass('AC-05',{duplicateVersion:b.version,stale:409,late:late.status});
});
await scenario(async({ok,seed,srv})=>{
  await seed('warehouse');
  const sweep=()=>ok('admin','/v1/demo/control/sweep-timeouts',{});
  srv.clock.advanceMs(14*86400000-1);
  assert.deepEqual((await sweep()).moved,[]);
  srv.clock.advanceMs(1);
  assert.deepEqual((await sweep()).moved,['R001']);
  assert.equal((await ok('cs',P+'?status=REVIEW')).items[0].inspectionResult,'TIMEOUT');
  pass('AC-06',{timeoutDays:14,emptyReasons:[422,422]});
});
await scenario(async({ok,seed,srv})=>{
  await seed('warehouse');
  srv.provider.setScript('R001',[{state:'SUCCESS',loseResponse:true}]);
  const item=await ok('wh',D+'/inspection',inspect);
  assert.equal(item.status,'REFUNDED');
  const calls=srv.provider.getCallsFor('R001');
  assert.equal(calls.refund,1);assert.ok(calls.lookup>=1);assert.equal(srv.provider.successCount('R001'),1);
  pass('AC-07',calls);
});
await scenario(async({ok,seed,srv,req})=>{
  await seed('warehouse');
  srv.provider.setScript('R001',Array.from({length:3},()=>({state:'TEMP_UNACCEPTED'})));
  const delays=[];
  srv.orchestrator.sleeper=async ms=>{delays.push(ms);srv.clock.advanceMs(ms)};
  const result=await ok('wh',D+'/inspection',inspect);
  assert.equal(result.status,'RECONCILE');
  await srv.orchestrator.handleApproved('R001');
  assert.deepEqual(delays,[2000,4000]);
  const route=D+'/reconcile';
  assert.equal((await req('recon',route,{...receipt,version:4})).code,409);
  assert.equal((await ok('recon',route,receipt)).status,'RECONCILE');
  srv.provider.settleReceipt('R001',12900,'P001');
  assert.equal((await ok('recon',route,{...receipt,providerRef:'wrong'})).status,'RECONCILE');
  assert.equal((await ok('recon',route,{...receipt,evidenceRef:' '})).status,'RECONCILE');
  assert.equal((await ok('recon',route,receipt)).status,'REFUNDED');
  assert.equal((await req('recon',route,receipt)).code,409);
  const count=srv.provider.getCallsFor('R001').refund;
  assert.equal(count,3);
  pass('AC-08',{delays,submissions:count,verifiedReceipt:true});
});
await scenario(async({seed,srv,ok})=>{
  await seed('reconcile');
  const path=D+'/reconcile';
  srv.provider.lookupOverride.set('R001',[{state:'SUCCESS',providerRef:'P001',amountFen:12901}]);
  assert.equal((await ok('recon',path,receipt)).status,'RECONCILE');
});
// A later update sorts first. Equal times use return ID, not insertion order.
await scenario(async({srv,ok,req})=>{
  for(const line of ['L003','L002','L001']){
    srv.store.base.orderLines.set(line,{orderLineId:line,buyerId:'BUYER-1',amountFen:12900,signedAt:fixed,returnable:true});
    if(line==='L001')srv.clock.advanceMs(1);
    await ok('buyer',P,{...apply,orderLineId:line},'key-'+line);
  }
  const wh=await ok('wh',P+'?status=WAIT_INSPECTION');
  assert.deepEqual(wh.items.map(x=>x.returnId),['R001','R002','R003']);
  assert.equal(wh.items[0].updatedAt,Date.parse(fixed)+1);
  assert.equal(wh.items[1].updatedAt,wh.items[2].updatedAt);
  assert.equal((await req(null,P+'?status=WAIT_INSPECTION')).code,401);
  assert.equal((await req('cs',P+'?status=RECONCILE')).code,403);
  assert.equal((await req('recon',P+'?status=REVIEW')).code,403);
  assert.equal((await req('other',D+'/reconcile',receipt)).code,403);
  const actions=['inspection','decision','reconcile'];
  for(const action of actions) assert.equal((await req(null,D+'/'+action,{})).code,401);
  for(const id of ['R001','R002']){
    srv.provider.setScript(id,[{state:'UNKNOWN'}]);
    await ok('wh',P+'/'+id+'/inspection',{...inspect,eventId:'wh-'+id});
    srv.provider.settleReceipt(id,12900,'P001');
  }
  assert.equal((await ok('recon',D+'/reconcile',receipt)).status,'REFUNDED');
  assert.equal((await ok('recon',P+'/R002/reconcile',receipt)).status,'RECONCILE');
  assert.equal((await ok('buyer',P+'/R002')).refundConfirmed,false);
  const remaining=await ok('recon',P+'?status=RECONCILE');
  assert.deepEqual(remaining.items.map(i=>i.returnId),['R002']);
  log.additional={queueOrder:wh.items.map(i=>i.returnId),duplicateReceiptBlocked:true};
});
const coverage=parseDesignSpec(spec).apis.map(({method,path})=>{
  const actual=path.replace('{id}','R001');
  const statuses=[...new Set(log.history.filter(x=>x.path.split('?')[0]===actual&&x.method===method).map(x=>x.http))];
  assert.ok(statuses.some(x=>x>=200&&x<300),path);
  return {method,path,statuses};
});
assert.deepEqual(missingAccessChecks(spec,coverage),[]);
log.coverage=coverage;
save();

const browser=await chromium.launch();
const btn=(page,name)=>page.getByRole('button',{name,exact:true});
const text=(page,value)=>page.getByText(value,{exact:true}).waitFor({state:'visible'});
async function visit(srv,path,width=390){
  const page=await browser.newPage({viewport:{width,height:width===390?844:900},deviceScaleFactor:1,locale:'zh-CN'});
  page.setDefaultTimeout(6000);
  page.on('response',r=>{
    const path=new URL(r.url()).pathname;
    if(path.startsWith(P)) log.history.push({surface:'browser',width,path,method:r.request().method(),http:r.status()});
  });
  await page.goto(srv.baseUrl+path);
  await page.locator('.amount').waitFor();
  return page;
}
const amount='129.00 元';
try {
  for(const width of [1440,390]) await scenario(async({srv})=>{
    const buyer=await visit(srv,'/apply',width);
    assert.ok(await btn(buyer,'提交申请').isDisabled());
    await buyer.locator('select').selectOption('DAMAGED');
    const writes=[];
    buyer.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith(P))writes.push(r.postData())});
    await btn(buyer,'提交申请').dblclick();
    await text(buyer,'待验货');assert.equal(writes.length,1);
    assert.ok(!await buyer.getByText('退款成功').count());
    const wh=await visit(srv,'/warehouse',width);
    await btn(wh,'不合格').click();
    await text(wh,'暂无记录');
    const cs=await visit(srv,'/review',width);
    await cs.locator('select').selectOption('TIMEOUT');
    await text(cs,'暂无记录');
    await cs.locator('select').selectOption('FAIL');
    await cs.locator('textarea').fill('  ');
    assert.ok(await btn(cs,'批准').isDisabled() && await btn(cs,'拒绝').isDisabled());
    srv.provider.setScript('R001',[{state:'UNKNOWN'}]);
    await cs.locator('textarea').fill('确认损坏');
    await btn(cs,'批准').click();
    await text(cs,'暂无记录');
    await btn(buyer,'刷新').click();await text(buyer,'退款核对中');
    const recon=await visit(srv,'/reconcile',width);
    assert.ok(await btn(recon,'核实成功').isDisabled());
    await recon.getByLabel('渠道流水号').fill('P001');
    assert.ok(await btn(recon,'核实成功').isDisabled());
    await recon.getByLabel('回执引用').fill('E001');
    await btn(recon,'核实成功').click();
    await text(recon,'回执未核实，仍需人工核对');
    srv.provider.settleReceipt('R001',12900,'P001');
    await recon.getByLabel('渠道流水号').fill('P001');
    await recon.getByLabel('回执引用').fill('E001');
    await btn(recon,'核实成功').click();
    await text(recon,'暂无记录');
    await btn(buyer,'刷新').click();await text(buyer,'退款成功');await text(buyer,amount);
    assert.equal(srv.provider.successCount('R001'),1);
    const ledger=srv.provider.submittedEntries('R001');
    assert.equal(ledger.find(x=>x.state==='SUCCESS').amountFen,12900);
    log['flow'+width]={writes:writes.length,ledger,audits:srv.store.audits.get('R001'),calls:srv.provider.getCallsFor('R001')};
    await buyer.screenshot({path:root+'final-'+width+'.png',fullPage:true});
    for(const page of [wh,cs,buyer,recon])await page.close();
    console.log('真实浏览器五页联调',width);
  });
  await scenario(async({srv,seed,ok})=>{
    await seed('review');
    const cs=await visit(srv,'/review');
    await cs.locator('textarea').fill('同意');
    await ok('cs',D+'/decision',{...decide,reason:'另一位客服已处理',decision:'REJECT'});
    await btn(cs,'批准').click();
    await text(cs,'记录已更新，请刷新');
    assert.ok(await btn(cs,'批准').isDisabled() && await btn(cs,'拒绝').isDisabled());
    await btn(cs,'刷新').click();await text(cs,'暂无记录');
    const buyer=await visit(srv,'/returns/R001');
    await text(buyer,'已拒绝');await text(buyer,'另一位客服已处理');
    await cs.close();await buyer.close();
  });
  await scenario(async({srv})=>{
    const buyer=await visit(srv,'/apply');
    const requests=[];
    await buyer.route('**/v1/returns',async route=>{
      const req=route.request();
      requests.push([req.headers()['idempotency-key'],req.postData()]);
      if(requests.length===1) {
        await route.fetch(); // Commit on the server, lose only the response.
        await route.abort('timedout');
      } else await route.continue();
    });
    await buyer.locator('select').selectOption('UNWANTED');
    await btn(buyer,'提交申请').click();await btn(buyer,'重试').click();
    await text(buyer,'待验货');
    assert.equal(requests.length,2);assert.ok(requests[0][0]);assert.deepEqual(requests[0],requests[1]);
    assert.equal(events(srv),1);
    await buyer.close();
    pass('AC-10',{retrySameKeyAndBody:true,conflictRefresh:true,duplicateClicks:log.flow390.writes});
  });
  await scenario(async({srv,seed})=>{
    await seed('warehouse');
    const wh=await visit(srv,'/warehouse');
    await btn(wh,'合格').click();await text(wh,'暂无记录');
    const buyer=await visit(srv,'/returns/R001',1440);
    await text(buyer,amount);await text(buyer,'退款成功');
    const mobile=await visit(srv,'/returns/R001',390);
    await text(mobile,amount);await text(mobile,'退款成功');
    const paid=srv.provider.submittedEntries('R001').filter(x=>x.state==='SUCCESS');
    assert.equal(paid.length,1);assert.equal(paid[0].amountFen,12900);
    pass('AC-11',{paid,display:amount,viewports:[390,1440]});
    const hit=()=>btn(mobile,'刷新').evaluate(b=>{
      const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    });
    assert.ok(await hit());
    await btn(mobile,'刷新').evaluate(b=>{
      const r=b.getBoundingClientRect(),cover=document.createElement('div');
      cover.id='fault';cover.style.cssText='position:fixed;background:#b42318;z-index:10;left:'+r.x+'px;top:'+r.y+'px;width:'+r.width+'px;height:'+r.height+'px';
      document.body.append(cover);
    });
    const blocked=!(await hit());
    assert.ok(blocked);
    await mobile.screenshot({path:root+'occlusion.png',fullPage:true});
    await mobile.locator('#fault').evaluate(el=>el.remove());
    const restored=await hit();
    const duplicate=paid.concat({...paid[0],providerRef:'injected'});
    const results=[review(duplicate,blocked),review(paid,blocked),review(duplicate,!restored),review(paid,!restored)];
    assert.deepEqual(results.map(x=>x.tickets),[['M4','M5'],['M5'],['M4'],[]]);
    assert.deepEqual(results.map(x=>x.publish),[false,false,false,true]);
    pass('AC-12',results);
    for(const page of [buyer,wh,mobile])await page.close();
  });
  log.ok=true;save();
} finally {await browser.close();}

function review(ledger,blocked){
  const tickets=[];
  if(ledger.filter(x=>x.state==='SUCCESS').length!==1) tickets.push('M4');
  if(blocked) tickets.push('M5');
  return {tickets,publish:tickets.length===0};
}
