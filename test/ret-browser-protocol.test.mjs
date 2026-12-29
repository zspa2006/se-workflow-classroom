import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { alignReturnIdWidth, scenarioRule } from '../lib/orchestration/generation-rules.mjs';
import { stepDiagnostic, queueReadSteps, expandStepId } from '../lib/runtime/browser-flow.mjs';
import { reviewFilterLabels, filterDiagnostic } from '../lib/runtime/ret-routes.mjs';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';
import { explain, extraButtonFeedback, layoutFeedback, spacingFeedback, initialStateFeedback } from '../lib/runtime/ret-visual.mjs';
import { ReworkEngine } from '../lib/orchestration/rework-engine.mjs';

const spec = await readFile(new URL('../spec/cases/ret-001/RET-001-v1.1.md', import.meta.url), 'utf8');

test('客服筛选失败时区分服务端缺单与页面二次过滤，不输出记录内容', () => {
  const row = {returnId:'R002',reason:'private'};
  assert.equal(filterDiagnostic(null,'R002'),'');
  assert.match(filterDiagnostic([row],'R003'),/不包含本单/);
  assert.match(filterDiagnostic([row],'R002'),/没有 filterType/);
  assert.doesNotMatch(filterDiagnostic([row],'R002'),/private|R002/);
  assert.doesNotMatch(filterDiagnostic([{...row,filterType:'fail'}],'R002'),/没有 filterType/);
  assert.match(scenarioRule(spec,'integration'),/不得放宽权限/);
});

test('双视口基准与五页实测预留时间，保留显式时限、费用和调用上限', () => {
  const limitsFor = (specText,limits) => new FullAutoOrchestrator({
    baseRunsDir:'.', specText, limits, llmAdapter:async () => assert.fail('不应发起调用'),
  }).budgetStore.limits;
  const normal = limitsFor('普通项目');
  assert.equal(normal.maxDurationMs,30*60*1000);
  assert.deepEqual(limitsFor(spec),{...normal,maxDurationMs:60*60*1000});
  const custom = {maxDurationMs:5000,globalBudgetFen:120,globalMaxCalls:8};
  assert.deepEqual(limitsFor(spec,custom),{...normal,...custom});
});

test('M1 序号只在冻结首单与生成格式明确冲突时对齐，不改其他编号、契约或测试', () => {
  const content = [
    'function nextReturnId(store) {',
    '  const n = store.returns.size + 1;',
    "  const id = `R${String(n).padStart(4, '0')}`;",
    '  return id;',
    '}',
    "const eventId = `R${String(n).padStart(4, '0')}`;",
  ].join('\n');
  const file = {path:'src/modules/m1/index.mjs',content};
  const contracts = [{content:"const demo = {returnId: 'R001'}"}];
  const fixed = alignReturnIdWidth(file,contracts);
  assert.equal(fixed,content.replace('padStart(4','padStart(3'));
  assert.equal(alignReturnIdWidth({...file,content:fixed},contracts),fixed);
  assert.equal(alignReturnIdWidth(file,[]),content);
  assert.equal(alignReturnIdWidth(file,[...contracts,{content:'returnId: "R0001"'}]),content);
  for (const path of ['src/modules/m4/index.mjs','src/modules/m1/index.test.mjs','src/contracts/shared.mjs']) {
    assert.equal(alignReturnIdWidth({path,content},contracts),content);
  }
  const ambiguous = [content,content].join('\n');
  assert.equal(alignReturnIdWidth({...file,content:ambiguous},contracts),ambiguous);
});

test('捕获的主键用于动态按钮和断言，保留前导零，拒绝未捕获和选择器注入', () => {
  assert.equal(expandStepId('#inspectFail-{{id}}','R0001',true),'#inspectFail-R0001');
  assert.equal(expandStepId('单号 {{id}}，流水 {{id}}','$&.1'),'单号 $&.1，流水 $&.1');
  assert.equal(expandStepId('#row-{{id}}','R:1,#x',true),'#row-R\\3a 1\\2c \\23 x');
  assert.equal(expandStepId('#{{id}}','12',true),'#\\31 2');
  assert.equal(expandStepId('#apply',undefined,true),'#apply');
  assert.throws(() => expandStepId('#{{id}}',undefined,true),/尚未捕获/);
});

test('客服筛选支持等义标签，仍拒绝缺失、禁用、重名或等值的选项', () => {
  const timeout = {label:'超时', value:'TIMEOUT'};
  const fail = {label:'验货失败', value:'FAIL'};
  assert.deepEqual(reviewFilterLabels([timeout,fail]),{timeout:'超时',failed:'验货失败'});
  assert.deepEqual(reviewFilterLabels([{...timeout,label:'验货超时'},{...fail,label:'验货不合格'}]),
    {timeout:'验货超时',failed:'验货不合格'});
  for (const opts of [[fail],[timeout,fail,timeout],[timeout,{...fail,disabled:true}],
    [timeout,{...fail,value:timeout.value}],[fail,{...timeout,label:'请求超时'}]]) {
    assert.throws(() => reviewFilterLabels(opts));
  }
});

test('补查队列要求先查列表再查同一单，两个查询都要有断言，禁止再次捕获或混合操作', () => {
  const mobile = [{click:'#list'},{expect:'#rows',text:'暂无记录'},{set:'#id',value:'{{id}}'},
    {click:'#read'},{expect:'#result',text:'退款成功'}];
  assert.equal(queueReadSteps({mobile}),mobile);
  for (let i=0;i<mobile.length;i++) assert.equal(queueReadSteps({mobile:mobile.filter((_,j) => j!==i)}),null);
  for (const step of [{capture:'#x'},{click:1,set:'#x',value:'x'},{expect:'#x'},null,{click:''}]) {
    assert.equal(queueReadSteps({mobile:[...mobile,step]}),null);
  }
});

test('仅 RET-001 v1.1 对应模块收到约定，退款与联调共享独立回执要求', () => {
  for (const [id,match] of [['M1',/201/],['M2',/168小时/],['M3',/筛选/],['M4',/独立.*回执/],['M6',/AC-12/]]) {
    const kind = id==='M6' ? 'verification' : 'backend';
    assert.match(scenarioRule(spec,kind,id),match);
    assert.equal(scenarioRule('另一个项目',kind,id),'');
  }
  assert.equal(scenarioRule(spec,'backend','M9'),'');
  assert.match(scenarioRule(spec,'integration'),/P999.*E001/);
  assert.match(scenarioRule(spec,'frontend'),/验货前.*查询列表/);
});
const baselines = JSON.parse(await readFile(new URL('../spec/cases/ret-001/baseline-v11/measurements.json', import.meta.url), 'utf8'));

test('相同报错前缀下通过图数从 2 到 6 是进展，来回振荡和总次数仍熔断', () => {
  const engine = new ReworkEngine({maxNoProgress:2, maxTotalReworks:6});
  const decide = (matchedViews,taskId='T5') => engine.decideNextAction({
    taskId,stage:'review_rework',matchedViews,error:new Error('AC-09 申请页仍有像素差异'),
  });
  decide(2);
  decide(2);
  assert.equal(engine.trackerFor('T5').noProgressCount,1);
  assert.notEqual(decide(6).action,'circuit_break');
  assert.equal(engine.trackerFor('T5').noProgressCount,0);
  decide(2);
  assert.equal(decide(6).action,'circuit_break');
  for (let i=1;i<=6;i++) assert.notEqual(decide(i,'other').action,'circuit_break');
  assert.equal(decide(7,'other').action,'circuit_break');
});

test('识别仓库按钮误禁用及仅申请页标题行的 4px 偏移', () => {
  const bad = [{label:'合格',disabled:true},{label:'不合格',disabled:true}];
  assert.match(initialStateFeedback('/warehouse',bad,[],[]),/禁用.*pending.*409/);
  assert.equal(initialStateFeedback('/warehouse',[{label:'合格',disabled:false}],[],[]),'');
  assert.equal(initialStateFeedback('/review',bad,[],[]),'');
  assert.match(initialStateFeedback('/reconcile',[{label:'核实成功',disabled:false}],[],[]),/两个输入框/);
  assert.equal(initialStateFeedback('/reconcile',[{label:'核实成功',disabled:true}],[],[]),'');
  const ref = baselines['apply-390.png'].items;
  const items = ref.map(([s,x,y])=>[s,x,y+(s==='订单信息'?2:4)]);
  assert.match(initialStateFeedback('/apply',[],ref,items),/30px.*26px/);
  assert.equal(initialStateFeedback('/apply',[],ref,ref),'');
});

test('指出首个缺失间距的相邻容器，不推断负边距或重复移动后续行', () => {
  const ref = [['证据',33,367],['裁决理由',33,405],['TEXTAREA',33,435]];
  const actual = [['证据',33,367],['裁决理由',33,389],['TEXTAREA',33,419]];
  const gap = {label:'裁决理由',y:389,gap:0,selector:'.rows + .form'};
  assert.match(spacingFeedback(ref,actual,[gap]),/裁决理由.*\.rows \+ \.form.*0px.*16px/);
  assert.equal(spacingFeedback(ref,ref,[gap]),'');
  assert.equal(spacingFeedback(ref,actual,[{...gap,gap:20}]),'');
});

test('重复字段不能被误报为单纯下移，比较不消耗原始测量', () => {
  const target = baselines['apply-390.png'].items;
  const seen = structuredClone(target);
  const pos = seen.findIndex(item => item[0] === '退货原因');
  seen.splice(pos,0,seen[pos],['—',121,265]);
  assert.match(explain(target,seen),/额外可见内容.*重复可见内容.*退货原因.*只读原因/);
  assert.equal(seen.length,target.length+2);
  for (const {items} of Object.values(baselines)) assert.equal(explain(items, items), '');
});

test('锁定图保留详情刷新，员工队列提示额外常驻按钮和重复控件', () => {
  const refresh={label:'刷新', x:16, y:474};
  assert.equal(extraButtonFeedback(baselines['returns-390.png'].items,[refresh],'/returns/R001'),'');
  assert.match(extraButtonFeedback(baselines['returns-390.png'].items,[refresh,refresh],'/returns/R001'),/多出按钮/);
  for (const route of ['warehouse','review','reconcile']) {
    for(const width of [390,1440]) {
      const items=baselines[route+'-'+width+'.png'].items;
      assert.match(extraButtonFeedback(items,[refresh],'/'+route),/刷新.*16,474.*版本冲突/);
    }
  }
  assert.match(layoutFeedback({problems:[],pixels:390,bounds:[0,55,389,55],size:[390,844]}),/顶栏/);
});

test('RET-001 生成页与测试计划共享员工队列和买家详情协议，不影响其他规格', () => {
  for (const role of ['frontend', 'integration']) {
    const rules = scenarioRule(spec, role);
    assert.match(rules, /先 set 角色为仓库.*GET .*WAIT_INSPECTION.*暂无记录.*再 set 角色为买家.*\{\{id\}\}.*退款成功/);
    assert.match(rules, /单号输入框.*capture/);
    assert.match(rules, /按 returnId 从 store 重新读取/);
  }
  assert.equal(scenarioRule('# 其他项目', 'integration'), '');
  assert.equal(scenarioRule(spec.replace('v1.1','v1.0'), 'frontend'), '');
});

test('浏览器返工证据区分手机隐藏列表、缺失选择器、可见但状态不符', () => {
  const step = { mobile:true, index:4, type:'expect', selector:'#listWrap', expected:'暂无记录', error:'超时' };
  const hidden = stepDiagnostic({...step, target:{count:1,visible:false}});
  assert.match(hidden, /窄屏 390.*第 5 步.*#listWrap.*暂无记录.*不可见/);
  assert.match(stepDiagnostic({...step, target:{count:0}}), /找不到元素/);
  const wrong = stepDiagnostic({...step, mobile:false, target:{count:1,visible:true,text:'加载失败'}});
  assert.match(wrong, /桌面 1440.*暂无记录.*加载失败/);
  assert.doesNotMatch(wrong,/不可见/);
});
