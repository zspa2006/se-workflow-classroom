import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { scenarioRule } from '../lib/orchestration/generation-rules.mjs';
import { stepDiagnostic } from '../lib/runtime/browser-flow.mjs';

const spec = await readFile(new URL('../spec/cases/ret-001/RET-001-v1.1.md', import.meta.url), 'utf8');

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
