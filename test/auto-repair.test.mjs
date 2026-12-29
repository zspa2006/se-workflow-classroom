import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';

const sample = `# 数字展示
### M1 前端页面
- AC-01 页面有计算按钮
- AC-02 展示输入数字的平方
`;

const app = `export const square = n => n * n;
if (typeof document !== 'undefined') document.getElementById('compute').onclick = () => square(2);`;

const check = `import test from 'node:test';
import assert from 'node:assert/strict';
import { square } from '../public/app.js';
test('AC-02 正数', () => assert.equal(square(3), 9));`;

const acceptance = `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
test('AC-01 页面', async () => assert.match(await readFile('public/index.html', 'utf8'), /id="compute"/));`;

const entry = `import {createServer} from 'node:http';
createServer((req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404);
  res.end('ok');
}).listen(Number(process.env.PORT || 3000), '127.0.0.1');`;

const files = sources => ({ data: { files: Object.entries(sources).map(([path, content]) => ({ path, content })) } });

async function run(t, respond) {
  const baseRunsDir = await mkdtemp(join(tmpdir(), 'workflow-repair-'));
  t.after(() => rm(baseRunsDir, { recursive: true, force: true }));
  const orch = new FullAutoOrchestrator({
    baseRunsDir, specText: sample, enableVisualCheck: false,
    llmAdapter: async request => {
      if (request.taskId === 'WAVE0-CONTRACT') return files({ 'src/contracts/shared.mjs': 'export const version = 1;' });
      return respond(request.taskId, JSON.parse(request.userPrompt), request.systemPrompt);
    },
  });
  return orch.run();
}

test('静态检查自动修复缺失 ID，保留关联文件并要求独立集成测试补齐遗漏的 AC', async t => {
  let reviews = 0;
  let writes = 0;
  const state = await run(t, (id, input, prompt) => {
    if (id === 'T1' && !writes++) return files({
      'public/index.html': '<button id="wrong">Go</button>',
      'public/app.js': app,
      'src/square.test.mjs': check,
    });
    if (id === 'T1') {
      assert.match(input.reworkInstruction, /缺失的 ID：compute/);
      assert.match(prompt, /同一轮同步输出所有关联文件/);
      assert.equal(input.existing_files.length, 3);
      return files({ 'public/index.html': '<button id="compute">Go</button>' });
    }
    if (id === 'T1-REVIEW') {
      reviews++;
      assert.equal(input.selfTest.passed, 1);
      return { data: { verdict: 'pass', defects: [] } };
    }
    if (id === 'INTEGRATION-ASSEMBLE') {
      assert.equal(input.handoffs[0].files.length, 3);
      return files({
        'package.json': '{"type":"module"}', 'src/server.mjs': entry, 'tests/main.test.mjs': acceptance,
      });
    }
    assert.equal(id, 'INTEGRATION-FIX-1');
    assert.match(input.feedback.join(), /独立集成测试.*AC-02/);
    return files({ 'tests/main.test.mjs': acceptance + "\nimport { square } from '../public/app.js';\ntest('AC-02 负数', () => assert.equal(square(-5), 25));" });
  });
  assert.equal(state.status, 'delivered', state.stopReason);
  assert.equal(reviews, 1);
  assert.equal(state.taskRecords.T1.staticCheck.status, 'passed');
  assert.equal(state.metrics.acPassed, 2);
  assert.equal(state.metrics.passedTests, 3);
  assert.equal(state.deliveryVerification.healthStatus, 200);
  assert.equal(state.deliveryVerification.testSummary.passed, 3);
});

test('预检失败时同轮收集独立测试缺口，全部修复后才允许交付', async t => {
  let repairs = 0;
  const state = await run(t, (id, input) => {
    if (id === 'T1') return files({
      'public/index.html': '<button id="compute">Go</button>', 'public/app.js': app, 'src/square.test.mjs': check,
    });
    if (id === 'T1-REVIEW') return { data: { verdict: 'pass', defects: [] } };
    if (id === 'INTEGRATION-ASSEMBLE') return files({
      'package.json': '{"type":"module"}',
      'src/server.mjs': "throw new Error('startup failed');\n" + entry,
      'tests/main.test.mjs': acceptance,
    });
    repairs++;
    assert.equal(id, 'INTEGRATION-FIX-1');
    assert.match(input.feedback.join(), /服务及压测预检.*startup failed/s);
    assert.match(input.feedback.join(), /独立集成测试.*AC-02/);
    return files({
      'src/server.mjs': entry,
      'tests/main.test.mjs': acceptance + "\nimport { square } from '../public/app.js';\ntest('AC-02 负数', () => assert.equal(square(-5), 25));",
    });
  });
  assert.equal(repairs, 1);
  assert.equal(state.status, 'delivered', state.stopReason);
  assert.equal(state.metrics.acPassed, 2);
  assert.equal(state.deliveryVerification.healthStatus, 200);
});

test('独立评审给出矛盾判定时保留 blocker，不允许到达上限后仅凭自检放行', async t => {
  let integrated = false;
  const state = await run(t, id => {
    if (id === 'T1') return files({
      'public/index.html': '<button id="compute">Go</button>', 'public/app.js': app, 'src/square.test.mjs': check,
    });
    if (id === 'T1-REVIEW') return { data: { verdict: 'pass', defects: [{
      description: '点击后没有更新展示内容', severity: 'blocker', defect_type: 'code_defect', requirement_ids: ['AC-02'],
    }] } };
    integrated = true;
    throw new Error('不应进入集成');
  });
  assert.equal(integrated, false);
  assert.equal(state.status, 'failed');
  assert.equal(state.currentStage, 'review_rework');
  assert.equal(state.taskRecords.T1.selfTest.status, 'passed');
  assert.match(state.stopReason, /无进展/);
  assert.equal(state.archivePath, null);
});

test('集成计数失败首轮就传递前后回调差异，修复观测后重新执行独立测试和干净回归', async t => {
  const observer = `${acceptance}
import { square } from '../public/app.js';
test('AC-02 计算后通知监听器', () => {
  let calls = 0;
  const count = () => { calls++; };
  const calculate = (value, notify) => notify(square(value));
  calculate(2, count);
  assert.equal(calls, 1);
  calculate(3, () => {});
  assert.equal(calls, 2);
});`;
  const sequence = [];
  const state = await run(t, (id, input) => {
    if (id === 'T1') return files({
      'public/index.html': '<button id="compute">Go</button>', 'public/app.js': app, 'src/square.test.mjs': check,
    });
    if (id === 'T1-REVIEW') return { data: { verdict: 'pass', defects: [] } };
    sequence.push(id);
    if (id === 'INTEGRATION-ASSEMBLE') return files({
      'package.json': '{"type":"module"}', 'src/server.mjs': entry, 'tests/main.test.mjs': observer,
    });
    const gap = input.failedAssertions[0].measurement.sincePreviousAssertion;
    assert.deepEqual(gap.callbacksNotReferenced, ['count']);
    assert.match(gap.actions, /calculate\(3, \(\) => \{\}\)/);
    if (id === 'INTEGRATION-DIAGNOSE-2') return { data: { rootCause: '第二次未传入计数回调' } };
    assert.equal(input.diagnosis.rootCause, '第二次未传入计数回调');
    return files({ 'tests/main.test.mjs': observer.replace('calculate(3, () => {})', 'calculate(3, count)') });
  });
  assert.equal(state.status, 'delivered', state.stopReason);
  assert.deepEqual(sequence, ['INTEGRATION-ASSEMBLE', 'INTEGRATION-DIAGNOSE-2', 'INTEGRATION-FIX-1']);
  assert.equal(state.deliveryVerification.testSummary.passed, 3);
  assert.equal(state.testMatrix.filter(r => r.status === 'passed').length, 2);
});
