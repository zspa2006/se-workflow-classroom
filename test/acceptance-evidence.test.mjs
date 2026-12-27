import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { IsolatedWorkspaceExecutor } from '../lib/runtime/workspace-executor.mjs';
import { guardNoTestWeakening } from '../lib/orchestration/defect-ledger.mjs';
import { sourceDigest, loadContract, auditSamples, verifyLoadEvidence, runMeasuredLoad } from '../lib/runtime/load-evidence.mjs';
import { browserRequirements, verifyGeneratedUI, missingAccessChecks } from '../lib/runtime/browser-flow.mjs';

const apis = [{method:'POST',path:'/tickets'},{method:'GET',path:'/tickets/{id}'}];
const spec = 'POST /tickets 请求头 Idempotency-Key。成功返回 201 和 {ticketId,status}。\n' +
  '2 个并发用户持续 1 分钟，创建接口响应时间 P95 不超过 50 毫秒。';
const fixture = { ...apis[0], headers:{ 'Idempotency-Key':'key-{{client}}' }, body:{ seat:'A{{client}}' } };
const contract = loadContract(spec,apis,fixture);
const target = {clients:2,durationMs:2000,p95Ms:50};

async function workspace(t) {
  const rootDir = await mkdtemp(join(tmpdir(),'load-guard-'));
  const executor = new IsolatedWorkspaceExecutor({rootDir});
  t.after(async () => {
    await executor.stopAllServers();
    await rm(rootDir, {recursive:true,force:true});
  });
  await executor.writeFileSafe('tests/load-request.json',JSON.stringify(fixture));
  return executor;
}

test('只从当前规格提取独立用户、幂等和响应契约，禁止以查询接口替代压测', () => {
  assert.deepEqual(contract, {method:'POST',path:'/tickets',status:201,idPath:'ticketId'});
  assert.throws(() => loadContract(spec,apis,apis[1]), /不能用其他路由/);
  assert.throws(() => loadContract(spec,apis,{...fixture,headers:{}}), /幂等键/);
  assert.throws(() => loadContract(spec,apis,{...fixture,body:{}}), /只换幂等键/);
  assert.equal(loadContract('GET /catalog',[{method:'GET',path:'/catalog'}],{method:'GET',path:'/catalog'}).idPath,null);
});

test('两次真实 HTTP 预检拦截错误成功码、串单、重放换号和缺少主键', async t => {
  const executor = await workspace(t);
  let mode, serial = 0;
  const server = createServer((req,res) => {
    const ticketId = mode === 'missing' ? undefined : mode === 'same' ? 'shared' :
      mode === 'changed' ? ++serial : req.headers['idempotency-key'];
    res.writeHead(mode === 'status' ? 200 : 201);
    res.end(JSON.stringify({ticketId}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const run = () => runMeasuredLoad({executor,spec,apis,preflight:true,url:'http://127.0.0.1:'+server.address().port});
  mode = 'status'; await assert.rejects(run(), /HTTP 201/);
  mode = 'missing'; await assert.rejects(run(), /缺少有效主键/);
  mode = 'same'; await assert.rejects(run(), /共用/);
  mode = 'changed'; await assert.rejects(run(), /不同主键/);
  mode = 'valid'; assert.ok((await run()).requests >= 4);
});

test('复算全量样本，超阈值、缺失用户、样本篡改及代码变更不可误放行', async t => {
  const executor = await workspace(t);
  const samples = [[1,0,12,201,false,1],[2,1,22,201,false,2],[1,1001,11,201,true,1],[2,1002,25,201,true,2]];
  const sourceSha256 = await sourceDigest(executor);
  const trace = JSON.stringify({sourceSha256,samples});
  const report = {...target,contract,sourceSha256,sampleSha256:createHash('sha256').update(trace).digest('hex'),
    requests:4,elapsedMs:2020,observedP95Ms:25,maxMs:25,passed:true,statuses:{201:4},reusedConnections:2};
  report.audit = auditSamples(report,samples,target,contract);
  assert.deepEqual(report.audit.perClient,[2,2]);
  assert.throws(() => auditSamples(report,samples.slice(1),target,contract), /样本数量/);
  assert.throws(() => auditSamples({...report,elapsedMs:60000,durationMs:60000},samples,{...target,durationMs:60000},contract), /未持续/);
  const altered = structuredClone(samples);
  altered.at(-1)[2] = 100;
  assert.throws(() => auditSamples(report,altered,target,contract), /P95/);
  altered.at(-1)[5] = 1;
  assert.throws(() => auditSamples(report,altered,target,contract), /主键/);
  await executor.writeFileSafe('docs/load-report.json',JSON.stringify(report));
  await executor.writeFileSafe('evidence/load-samples.json',trace);
  assert.deepEqual(await verifyLoadEvidence(executor,target,report),report.audit);
  await executor.writeFileSafe('evidence/load-samples.json',trace+' ');
  await assert.rejects(verifyLoadEvidence(executor,target,report), /摘要/);
  await executor.writeFileSafe('evidence/load-samples.json',trace);
  await executor.writeFileSafe('src/changed.js','export const x=3;');
  await assert.rejects(verifyLoadEvidence(executor,target,report), /代码或夹具/);
});

test('显式角色约束要求相应的 HTTP 拒绝记录，独立页面流程必须提供可执行步骤', async t => {
  const text = '缺少身份返回 401，角色不符返回 403，跨买家访问隐藏资源并返回 404。模拟一笔交易，页面显示 37.50 元。同时注入重复和按钮遮挡。';
  assert.deepEqual(missingAccessChecks(text,[{statuses:[200,401,403]}]),[404]);
  assert.deepEqual(missingAccessChecks(text,[{statuses:[200,401,403,404]}]),[]);
  assert.deepEqual(browserRequirements(text,apis),{flow:true,display:'37.50',inject:true});
  assert.equal(browserRequirements('按钮可点击',apis).flow,false);
  const executor = await workspace(t);
  await assert.rejects(verifyGeneratedUI({executor,spec:text,apis}),/browser-flow\.json/);
});

test('返工允许修复计数回调，禁止把严格计数改小或改成宽松检查', () => {
  const before = "test('AC-07 clicks',()=>{let n=0;const fn=()=>{n+=1};run(fn);assert.equal(n,1);run(()=>{});assert.equal(n,2);});";
  const corrected = before.replace('run(()=>{})','run(fn)');
  assert.doesNotThrow(()=>guardNoTestWeakening(before,corrected));
  assert.throws(()=>guardNoTestWeakening(before,before.replace('n,2','n,1')),/计数断言/);
  assert.throws(()=>guardNoTestWeakening(before,before.replace('assert.equal(n,2)','assert.ok(n>=1)')),/计数断言/);
});
