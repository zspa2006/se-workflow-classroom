import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignAutoPlan, projectAutoStateToWorkbench, createAutoPanel } from '../auto-panel.mjs';
import { schedule } from '../workflow.mjs';
import { validateRuntime } from '../interaction.mjs';

function fixture() {
  const tasks = ['backend', 'frontend', 'verification'].map((kind, i) => ({
    id: 'T' + (i + 1), kind, title: kind, acceptanceIds: ['AC-01'],
  }));
  return {
    status: 'failed', currentStage: 'real_testing_integration', startedAt: '2025-01-01T11:00:00Z',
    finishedAt: '2025-01-01T11:01:00Z', stopReason: 'x'.repeat(2400),
    frozenContract: {project: 'Example', specId: 'X', version: 1, acceptanceCriteria: [{id: 'AC-01', text: 'example'}]},
    stages: {contract_freeze: {status: 'done'}, real_testing_integration: {status: 'failed'}},
    tasks, dependencies: {T1: [], T2: [], T3: ['T1', 'T2']}, waves: [{taskIds: ['T1', 'T2']}, {taskIds: ['T3']}],
    taskRecords: Object.fromEntries(tasks.map(t => [t.id, {status: 'done', attempts: 1}])),
  };
}

test('全自动导出可通过原版计划和执行记录校验，失败证据保留原时间', () => {
  const state = fixture();
  const {plan, runtime, arrangement} = projectAutoStateToWorkbench(state);
  const restored = schedule(JSON.parse(JSON.stringify(plan)), 2);
  assert.deepEqual(restored.dependencies, arrangement.dependencies);
  validateRuntime(runtime, plan, restored);
  assert.equal(runtime.T4.status, 'failed');
  assert.equal(runtime.T4.notes[0].time, state.finishedAt);
  assert.equal(runtime.T4.notes[0].note.length, 2000);
});

test('旧版只依赖尾节点的全自动 JSON 可重载，错误的测试目标仍然拒绝', () => {
  const {plan} = projectAutoStateToWorkbench(fixture());
  const gate = plan.tasks.at(-1);
  gate.inputs = [plan.tasks.at(-2).output];
  delete plan.tasks.at(-2).test;
  assert.throws(() => schedule(plan, 2), /必须依赖/);
  schedule(alignAutoPlan(plan), 2);
  assert.deepEqual(alignAutoPlan(plan).tasks.at(-1).inputs, ['t3_artifact', 't1_artifact', 't2_artifact']);
  gate.test.targets.push('T99');
  assert.throws(() => schedule(alignAutoPlan(plan), 2), /必须依赖/);
});

test('早期失败无残留图，终止任务不再显示执行中，暂停不伪造成功', () => {
  assert.equal(projectAutoStateToWorkbench({status: 'failed', tasks: []}), null);
  const state = fixture();
  state.taskRecords.T2.status = 'running';
  state.currentStage = 'coding_selfcheck';
  state.stages.real_testing_integration.status = 'pending';
  assert.equal(projectAutoStateToWorkbench(state).runtime.T2.status, 'failed');
  state.status = 'paused';
  assert.equal(projectAutoStateToWorkbench(state).runtime.T2.status, 'waiting');
});

test('本地查看不能提交新运行或继续暂停的模型请求', async t => {
  const listeners = new Map();
  const original = globalThis.document;
  t.after(() => {
    if (original) globalThis.document = original;
    else delete globalThis.document;
  });
  globalThis.document = {getElementById: () => null};
  const panel = createAutoPanel({querySelector: selector => ({
    addEventListener: (_, callback) => listeners.set(selector, callback),
  })}, {localOnly: true, getApiKey() { assert.fail('不应读取密钥'); }});
  await assert.rejects(panel.startFromSpec('example'), /禁用付费/);
  assert.ok(listeners.has('#auto-resume-btn'));
  await listeners.get('#auto-resume-btn')();
});
