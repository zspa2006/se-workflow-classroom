import test from 'node:test';
import assert from 'node:assert/strict';
import { refundFeedback, scenarioRule, refundProtocol } from '../lib/orchestration/generation-rules.mjs';
import {readFileSync} from 'node:fs';
test('RET v1.1 退款契约在架构、实现和集成中一致且不污染其他规格',()=>{
 const spec=readFileSync(new URL('../spec/cases/ret-001/RET-001-v1.1.md',import.meta.url),'utf8');
 for (const role of ['architect','backend','integration']) {
  assert.ok(scenarioRule(spec,role,'M4').includes(refundProtocol));
  assert.equal(scenarioRule('other',role,'M4'),'');
 }
});
test('定位退款渠道脚本缺少 verdicts 包装，正确输入不误报',()=>{
 const check=content=>refundFeedback([{content:'function createChannel({ verdicts = {} } = {}) {}'},{path:'test.mjs',content}]);
 for(const key of ['R010','[DEMO.returnId]']) assert.match(check('createChannel({ '+key+': {} })'),/verdicts/);
 assert.equal(check('createChannel({verdicts:{R001:{}}})'),'');
});
