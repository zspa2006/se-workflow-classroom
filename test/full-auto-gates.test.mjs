import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { IsolatedWorkspaceExecutor } from '../lib/runtime/workspace-executor.mjs';
import { checkWorkspace, checkLayout, missingDomIds } from '../lib/runtime/static-check.mjs';
import { bindEvidenceToTestMatrix, runNodeTestSuite } from '../lib/runtime/verification-runner.mjs';
import { assertionContext, createDeepSeekAdapter, parseCodeBlocksOrJson } from '../lib/orchestration/auto-engine.mjs';
import { ReworkEngine, classifyFailure, FAILURE_KINDS } from '../lib/orchestration/rework-engine.mjs';
import { parseDesignSpec } from '../lib/orchestration/contract-freeze.mjs';
import { previewSource } from '../lib/runtime/run-preview.mjs';
import { parseLoadTarget, runLoadCheck } from '../lib/runtime/load-check.mjs';

async function workspace(t, contents) {
  const rootDir = await mkdtemp(join(tmpdir(), 'workflow-gates-'));
  const executor = new IsolatedWorkspaceExecutor({ rootDir });
  t.after(async () => {
    await executor.stopAllServers();
    await rm(rootDir, { recursive: true, force: true });
  });
  for (const [path, source] of Object.entries(contents)) await executor.writeFileSafe(path, source);
  return executor;
}

test('静态解析检查多行导入、副作用导入和转导出，拒绝越界，不执行模块', async t => {
  const executor = await workspace(t, {
    'src/shared.mjs': 'throw Error("must not run"); export const x = 1;',
    'src/ui/card.js': `import {
      x } from '../shared.mjs?rev=1';
      // import './comment.js';
      const example = "import './string.js'";
      import './missing.js';
      export * from '../../../outside.mjs';`,
  });
  const result = await checkWorkspace(executor, await executor.listFiles());
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /src\/ui\/card\.js.*src\/ui\/missing.js/);
  assert.match(result.errors[1], /越界/);
  await executor.writeFileSafe('src/ui/card.js', "import '../shared.mjs';");
  assert.equal((await checkWorkspace(executor, await executor.listFiles())).status, 'passed');
});

test('前端拒绝第二份契约和过度拆分，测试文件不占用纯逻辑模块配额', () => {
  const files = ['public/index.html', 'public/styles.css', 'public/app.js', 'src/ui/x.mjs', 'src/ui/y.mjs', 'src/ui/y.test.mjs']
    .map(path => ({ path, content: 'data' }));
  assert.deepEqual(checkLayout(files, true), []);
  assert.match(checkLayout([...files, { path: 'src/ui/z.js' }], true).join(), /合并/);
  assert.match(checkLayout([{ path: 'public/contracts/shared.mjs' }]).join(), /禁止/);
  assert.match(checkLayout([{ path: 'public/copy.js', content: 'same' }], false, [{ content: 'same' }]).join(), /禁止/);
});

test('静态 DOM 校验精确报告去重后的 ID，忽略字符串、注释和 data-id', async t => {
  const html = `<input id='ok'><section ID = "list" data-id="lost"><!-- <i id="hidden"> --></section>`;
  const js = `document.querySelector('#list'); document.getElementById("ok");
    document.getElementById('lost'); document.querySelector("#lost"); document.querySelector('#hidden');
    // document.getElementById('comment')
    const sample = "querySelector('#text')";`;
  assert.deepEqual(missingDomIds(html, js), ['hidden', 'lost']);
  assert.deepEqual(missingDomIds(html, "const $ = id => document.getElementById(id); $('renamed'); $('ok');"), ['renamed']);
  const executor = await workspace(t, { 'public/index.html': html, 'public/app.js': js });
  const paths = await executor.listFiles();
  assert.deepEqual((await checkWorkspace(executor, paths, { frontend: true })).missingIds, ['hidden', 'lost']);
  await executor.writeFileSafe('public/index.html', html + '<div id="hidden"><b id="lost"></b></div>');
  assert.equal((await checkWorkspace(executor, paths, { frontend: true })).status, 'passed');
  await executor.writeFileSafe('src/shared.mjs', 'export const label = "ok"');
  await executor.writeFileSafe('public/app.js', "import { label } from '../src/shared.mjs';");
  assert.match((await checkWorkspace(executor, paths, { frontend: true })).errors.join(), /静态资源根目录/);
});

test('真实定时器挂起返回 124，诊断进入 stderr 和 TAP，计入代码返工', async t => {
  const executor = await workspace(t, {
    'hang.test.mjs': "import test from 'node:test'; test('AC-01 timer', () => { setInterval(() => {}, 1000); });",
  });
  const result = await runNodeTestSuite(executor, ['hang.test.mjs'], { timeoutMs: 1000, evidenceDir: executor.rootDir });
  assert.equal(result.exitCode, 124);
  assert.equal(result.status, 'failed');
  assert.match(result.stderr, /测试进程未退出.*HTTP Server.*setInterval.*Promise/);
  assert.match(await readFile(result.evidencePath, 'utf8'), /server\.close/);
  const action = new ReworkEngine().decideNextAction({ taskId: 'T1', stage: 'review_rework', error: new Error(result.stderr) });
  assert.equal(action.action, 'rework');
});

test('跳过的测试和浏览器截图均不能补齐缺失的编号用例', async t => {
  const executor = await workspace(t, {
    'cases.test.mjs': "import test from 'node:test'; test.skip('AC-01 skip', () => {}); test('AC-10 ok', () => {});",
  });
  const suite = await runNodeTestSuite(executor, ['cases.test.mjs']);
  assert.equal(suite.status, 'failed');
  const rows = ['AC-01', 'AC-10', 'AC-11'].map(acId => ({ acId, levels: ['visual'] }));
  const visual = { status: 'passed', viewports: [{ status: 'passed', viewport: 'mobile' }] };
  assert.deepEqual(bindEvidenceToTestMatrix(rows, [suite], visual).map(r => r.status), ['not_executed', 'passed', 'not_executed']);
});

test('文件块协议解析多文件，拒绝截断的最后一个文件和被模型截断的响应', async () => {
  const block = '<<<FILE path="a.js">>>\nlet a = 1;\n<<<END_FILE>>>';
  assert.equal(parseCodeBlocksOrJson(block + '\n' + block.replace('a.js', 'b.js')).files.length, 2);
  assert.equal(parseCodeBlocksOrJson(block.replace('>>>', '>>')).files[0].content, 'let a = 1;\n');
  assert.throws(() => parseCodeBlocksOrJson(block + '\n<<<FILE path="b.js">>>\nlet b = '), /截断/);
  const call = createDeepSeekAdapter({ apiKey: 'fixture', fetchImpl: async () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: block } }],
  }) });
  await assert.rejects(call({ expectCodeBlocks: true }), /截断/);
});

test('节点预览只允许读取指定节点写盘清单，不返回敏感内容', async t => {
  const executor = await workspace(t, { 'public/app.js': 'original', 'private.js': 'private' });
  const run = { executor, getSnapshot: () => ({ tasks: [{}], taskRecords: { T1: { files: ['public/app.js'] } } }) };
  await executor.writeFileSafe('public/app.js', 'updated');
  assert.equal((await previewSource(run, 'T1', '0')).content, 'updated');
  await assert.rejects(previewSource(run, 'T1', '../private.js'));
  await assert.rejects(previewSource(run, 'T2', '0'));
  await executor.writeFileSafe('public/app.js', 'sk-' + 's'.repeat(30));
  await assert.rejects(previewSource(run, 'T1', '0'), /密钥/);
});

test('仅显式性能目标触发压测，拒绝工作区服务外的请求', async () => {
  assert.equal(parseLoadTarget('并发 3 次'), null);
  const target = parseLoadTarget('3 个并发用户持续 1 分钟，响应 P95 不超过 80 毫秒');
  assert.deepEqual(target, { clients: 3, durationMs: 60000, p95Ms: 80 });
  await assert.rejects(runLoadCheck('http://127.0.0.1:9001', target, { path: '//example.com/', method: 'POST' }), /本地接口/);
});

test('业务验收模块与独立端到端验证分配到不同职责', () => {
  const parsed = parseDesignSpec('# 设备工单\n### M1 维修验收\nPOST /jobs/{id}/accept\n### M2 端到端验证与发布判定\nverify(runId)');
  assert.deepEqual(parsed.modules.map(m => m.kind), ['backend', 'verification']);
});

test('模型传输中断可退避重试，计费拒绝立即停止', () => {
  assert.equal(classifyFailure(new TypeError('terminated')).kind, FAILURE_KINDS.MODEL_TRANSIENT);
  assert.equal(classifyFailure({ providerStatus: 402 }).kind, FAILURE_KINDS.MODEL_FATAL);
});

test('预检在独立端口发送真实请求，记录状态分布并拒绝 HTTP 404', async t => {
  const executor = await workspace(t, {
    'server.mjs': "import {createServer} from 'node:http'; createServer((req,res) => { res.statusCode = ['/health','/items/1','/items/2'].includes(req.url) ? 200 : 404; res.end(); }).listen(Number(process.env.PORT), '127.0.0.1');",
  });
  const { url } = await executor.startServer({ entryFile: 'server.mjs', healthPath: '/health' });
  const target = { clients: 2, durationMs: 500, p95Ms: 5000 };
  const signal = AbortSignal.timeout(10000);
  const report = await runLoadCheck(url, target, { path: '/items/{{client}}', method: 'POST' }, signal);
  assert.equal(report.passed, true);
  assert.equal(report.statuses[200], 2);
  await assert.rejects(runLoadCheck(url, target, { path: '/missing', method: 'GET' }, signal), /HTTP 404/);
  await assert.rejects(executor.startServer({ name: 'invalid-health', entryFile: 'server.mjs', healthPath: '/missing', timeoutMs: 1200 }), /HTTP 404/);
});

test('定位 TAP 中的失败语句与测试初始状态，支持带空格及中文的真实路径', async t => {
  const path = 'tests/初始化 case.test.mjs';
  const executor = await workspace(t, {
    [path]: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('AC-01 新增条数', () => {",
      "  const values = ['seed'];",
      "  values.push('new');",
      "  assert.equal(values.length, 1);",
      "});",
    ].join('\n'),
  });
  const result = await runNodeTestSuite(executor, [path]);
  assert.equal(result.status, 'failed');
  const [entry] = await assertionContext(executor, result, [path]);
  assert.equal(entry.path, path);
  assert.equal(entry.line, 6);
  assert.match(entry.statement, /values\.length/);
  assert.match(entry.context, /seed/);
});

test('计数断言失败时保留本用例早期回调和实际调用，不混入相邻用例', async t => {
  const path = 'tests/callback.test.mjs';
  const executor = await workspace(t, {
    [path]: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('previous', () => { let hits = 77; });",
      "test('AC-01 observe calls', async () => {",
      '  let hits = 0;',
      '  const count = () => { hits++; };',
      ...Array(50).fill(''),
      '  const invoke = async fn => fn();',
      '  await invoke(count);',
      '  assert.equal(hits, 1);',
      '  await invoke(() => Promise.resolve());',
      '  assert.equal(hits, 2);',
      '});',
      "test('next', () => { let hits = 99; });",
    ].join('\n'),
  });
  const result = await runNodeTestSuite(executor, [path]);
  assert.equal(result.failed, 1);
  const [entry] = await assertionContext(executor, result, [path]);
  assert.equal(entry.measurement.variable, 'hits');
  assert.deepEqual(entry.measurement.references.map(r => r.line), [5, 6, 59]);
  assert.match(entry.measurement.references[1].source, /hits\+\+/);
  assert.match(entry.context, /await invoke\(count\)/);
  assert.match(entry.context, /await invoke\(\(\) => Promise.resolve/);
  assert.doesNotMatch(entry.context, /previous|next/);
});
