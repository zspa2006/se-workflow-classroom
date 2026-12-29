import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseDesignSpec, freezeContract } from '../lib/orchestration/contract-freeze.mjs';
import { loadContract,sourceDigest } from '../lib/runtime/load-evidence.mjs';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLoadTarget } from '../lib/runtime/load-check.mjs';
import { browserRequirements, missingAccessChecks } from '../lib/runtime/browser-flow.mjs';
import { expandApiPaths } from '../lib/spec-paths.mjs';
import { hasReturnBaseline, scenarioRule } from '../lib/orchestration/generation-rules.mjs';
import { checkWorkspace } from '../lib/runtime/static-check.mjs';
import { IsolatedWorkspaceExecutor } from '../lib/runtime/workspace-executor.mjs';

const file = name => readFileSync(new URL('../deploy/ret-001-v1.0/tests/'+name,import.meta.url),'utf8');
const spec=file('RET-001-v1.1.md');
const frozen=freezeContract(parseDesignSpec(spec));

async function reviewFixture(t) {
  const root=await mkdtemp(join(tmpdir(),'se-ret-checkpoint-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const o=new FullAutoOrchestrator({baseRunsDir:root,specText:spec,llmAdapter:()=>assert.fail('复验检查点不应调用模型')});
  const ex=o.executor;
  await ex.init({clean:true});
  for(const f of frozen.contractFiles)await ex.writeFileSafe(f.path,f.content);
  const path='src/module.mjs';
  await ex.writeFileSafe(path,'export const value=2;');
  const snap={...o.getSnapshot(),status:'aborted',currentStage:'deploy_deliver',
    lastSucceededStage:'real_testing_integration',frozenContract:frozen,tasks:[{id:'T1'}],
    taskRecords:{T1:{reviewPassed:true,files:[path],handoff:{files:[{path,sha256:'earlier'}]}}},
    integrationFiles:[path]};
  await writeFile(join(o.runDir,'review-digest.txt'),await sourceDigest(ex));
  const save=()=>writeFile(join(o.runDir,'run-state.json'),JSON.stringify(snap));
  await save();
  return {o,ex,snap,save};
}
test('交付中止后复验原摘要，回到集成，不能直接沿用交付结果',async t=>{
  const {o}=await reviewFixture(t);
  await o.restoreReview();
  assert.equal(o.state.resumedIntegration,true);
  assert.equal(o.state.lastSucceededStage,'review_rework');
  assert.equal(o.state.stages.deploy_deliver.status,'pending');
  assert.equal(o.state.archivePath,null);
});
test('断点拒绝不同规格、评审不完整、被更改的集成文件或测试',async t=>{
  const {o,ex,snap,save}=await reviewFixture(t);
  o.specText=spec+'\n修订后的内容';
  await assert.rejects(o.restoreReview(),/仅可恢复/);
  o.specText=spec;
  snap.taskRecords.T1.reviewPassed=false;
  await save();
  await assert.rejects(o.restoreReview(),/评审不完整/);
  snap.taskRecords.T1.reviewPassed=true;
  await save();
  await ex.writeFileSafe('src/module.mjs','export const value=3;');
  await assert.rejects(o.restoreReview(),/源码或测试摘要不符/);
  await ex.writeFileSafe('src/module.mjs','export const value=2;');
  await ex.writeFileSafe('tests/extra.test.mjs','export const value=2;');
  await assert.rejects(o.restoreReview(),/源码或测试摘要不符/);
});

test('浏览器绝对导入从 public 根解析，不能直接读取服务端契约',async()=>{
  const ex=new IsolatedWorkspaceExecutor({rootDir:process.cwd()});
  ex.listFiles=async()=>['public/app.js','src/contracts/shared.mjs','public/helper.js'];
  ex.readFileSafe=async()=> "import '/src/contracts/shared.mjs'; import '/helper.js';";
  const got=await checkWorkspace(ex,['public/app.js']);
  assert.ok(got.errors.some(e=>e.includes('缺少文件 public/src/contracts/shared.mjs')));
  assert.ok(!got.errors.some(e=>e.includes('helper.js')));
});

test('已锁定的退货图仅用于对应规格，其他项目不引入特定业务流程',()=>{
  assert.equal(hasReturnBaseline(spec),true);
  assert.match(scenarioRule(spec,'frontend'),/筛选下拉/);
  assert.equal(scenarioRule(spec.replace('v1.1','v1.0'),'integration'),'');
  assert.equal(scenarioRule('# TEST-002 通用示例 v1.1\n基准图 R001','architect'),'');
});

test('紧凑规格识别标题编号、交付前置与并行契约，不混淆依赖',()=>{
  assert.equal(frozen.specId,'RET-001');
  assert.equal(frozen.specVersion,'v1.1');
  assert.deepEqual(frozen.dependencyGraph,{
    M1:{hard:[],contract:[]},M2:{hard:[],contract:['M1']},
    M3:{hard:['M1','M2'],contract:[]},M4:{hard:['M3'],contract:[]},
    M5:{hard:[],contract:['M1','M3','M4']},M6:{hard:['M4','M5'],contract:[]},
  });
  assert.equal(frozen.testMatrix.length,12);
  assert.ok(frozen.technicalDecisions.some(td=>td.rule.includes('UTC 毫秒整数')));
  assert.ok(frozen.dataModels.find(m=>m.name==='Return').fields.includes('amountFen'));
});
test('别名仅作用于已声明的接口，保留查询参数，验证压测路由与状态码',()=>{
  assert.deepEqual(frozen.apis.map(a=>a.method+' '+a.path),[
    'POST /v1/returns','POST /v1/returns/{id}/inspection','POST /v1/returns/{id}/decision',
    'POST /v1/returns/{id}/reconcile','GET /v1/returns/{id}','GET /v1/returns',
  ]);
  assert.equal(expandApiPaths('X=/orders，Y=X/{no}。GET Y?a=b GET Z GET XYZ'), 'X=/orders，Y=X/{no}。GET /orders/{no}?a=b GET Z GET XYZ');
  assert.deepEqual(parseLoadTarget(spec),{clients:20,durationMs:600000,p95Ms:500});
  const fixture=JSON.parse(file('load-request.json'));
  assert.deepEqual(loadContract(spec,frozen.apis,fixture),{method:'POST',path:'/v1/returns',status:201,idPath:'returnId'});
  assert.throws(()=>loadContract(spec,frozen.apis,{...fixture,method:'GET'}),/不能用其他路由/);
});
test('中文引号、无空格的 P95 与跨买家 404 不再漏验',()=>{
  assert.deepEqual(browserRequirements(spec,frozen.apis),{flow:true,display:'129.00',inject:true});
  assert.deepEqual(missingAccessChecks(spec,[{statuses:[200,401,403]}]),[404]);
  assert.equal(parseLoadTarget('20 个并发用户持续 10 分钟，P95 目标未指定'),null);
});
