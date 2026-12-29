import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scenarioRule } from '../lib/orchestration/generation-rules.mjs';
import { stepDiagnostic } from '../lib/runtime/browser-flow.mjs';
import { explain, extraButtonFeedback, layoutFeedback, spacingFeedback } from '../lib/runtime/ret-visual.mjs';

const spec = await readFile(new URL('../spec/cases/ret-001/RET-001-v1.1.md', import.meta.url), 'utf8');
const baselines = JSON.parse(await readFile(new URL('../spec/cases/ret-001/baseline-v11/measurements.json', import.meta.url), 'utf8'));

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
