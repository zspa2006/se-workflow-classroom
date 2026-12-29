import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localHttpsProxy, modelFetch } from '../lib/runtime/model-fetch.mjs';
import { routeFeedback, layoutFeedback } from '../lib/runtime/ret-visual.mjs';
import { PersistentBudgetStore } from '../lib/orchestration/budget-store.mjs';
import { classifyFailure } from '../lib/orchestration/rework-engine.mjs';
import { canRetryCheckpoint } from '../auto-panel.mjs';
import { FullAutoOrchestrator, resumeReviewAction } from '../lib/orchestration/auto-engine.mjs';

test('模型传输故障后重试必须重新预留，不能超过原调用上限', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'se-retry-request-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  let attempts = 0;
  const engine = new FullAutoOrchestrator({
    baseRunsDir:dir, specText:'# 设备工单\n### M1 维修验收\nPOST /jobs/{id}/accept',
    limits:{globalMaxCalls:1},
    llmAdapter:async () => { attempts++; throw new Error('ECONNRESET'); },
  });
  const result = await engine.run();
  assert.equal(result.status,'failed');
  assert.match(result.stopReason,/全局模型调用次数上限/);
  assert.equal(attempts,1);
  assert.equal(result.budget.totalUsage.unknown,1);
  assert.ok(result.budget.totalUsage.micros > 0);
});

test('未评审模块复现原有失败应返工，禁止跳过失败或复用未通过的检查点', () => {
  const failure = {status:'failed',passed:4,failed:1,total:5,exitCode:1};
  const pass = {status:'passed',passed:5,failed:0,total:5,exitCode:0};
  const pending = {selfTest:failure,reviewPassed:null};
  const reviewed = {selfTest:pass,reviewPassed:true};
  assert.equal(resumeReviewAction(pending, failure), 'repair');
  assert.equal(resumeReviewAction(pending, {...failure, failed:2}), 'stop');
  assert.equal(resumeReviewAction(pending, {...failure, status:'timeout'}), 'stop');
  assert.equal(resumeReviewAction(reviewed, failure), 'stop');
  assert.equal(resumeReviewAction(reviewed, {...pass,total:4}), 'stop');
  assert.equal(resumeReviewAction(reviewed, pass), 'reuse');
  assert.equal(resumeReviewAction(reviewed, pass, 'frontend'), 'review');
});

test('Windows 自动发现仅接受已启用、匹配 HTTPS 的本机代理', () => {
  const settings = value => 'ProxyEnable  REG_DWORD  0x1\r\nProxyServer REG_SZ '+value+'\r\n';
  assert.equal(localHttpsProxy(settings('127.0.0.1:8080')), 'http://127.0.0.1:8080');
  assert.equal(localHttpsProxy(settings('http=localhost:80;https=localhost:9000')), 'http://localhost:9000');
  assert.equal(localHttpsProxy(settings('127.0.0.1:8888').replace('0x1', '0x0')), '');
  for (const value of ['http=localhost:8080', 'proxy.example:8080', 'localhost:90000',
    '127.0.0.1.example:8080', 'user:password@localhost:8080']) {
    assert.equal(localHttpsProxy(settings(value)), '');
  }
});

test('连接超时可重试，日志不包含请求或底层错误详情，取消和 HTTP 错误不误报', async t => {
  const url = 'https://api.deepseek.com/chat/completions';
  const fake = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('private detail', { cause: {code:'UND_ERR_CONNECT_TIMEOUT'} });
  });
  await assert.rejects(modelFetch(url, {}), err => {
    assert.match(err.message, /连接超时.*UND_ERR_CONNECT_TIMEOUT/);
    assert.doesNotMatch(err.message, /private detail/);
    return classifyFailure(err).retryable;
  });
  await assert.rejects(modelFetch(url, {signal:AbortSignal.abort()}), /private detail/);
  fake.mock.mockImplementation(async () => new Response(null, {status:402}));
  assert.equal((await modelFetch(url, {})).status, 402);
  assert.equal(classifyFailure({providerStatus:402}).retryable, false);
  assert.equal(fake.mock.calls.length, 3);
});

test('用量缺失的回执保留原预留金额，恢复后当轮和全局预算均不重置', async t => {
  const runDir = await mkdtemp(join(tmpdir(), 'se-retry-budget-'));
  t.after(() => rm(runDir, {recursive:true, force:true}));
  const create = () => new PersistentBudgetStore({runDir, runId:'run-01234567', limits:{roundMaxCalls:2}});
  const before = create();
  await before.init();
  await (await before.reserveCall({taskId:'T5',callId:'timeout'})).settle(null);
  await (await before.reserveCall({taskId:'T5',callId:'rejected'})).settle(null,{rejected:true});
  assert.ok(before.totalUsage.micros > 0);
  const after = create();
  await after.init();
  assert.deepEqual(after.totalUsage, before.totalUsage);
  assert.deepEqual(after.roundUsage, before.roundUsage);
  const next = await after.reserveCall({taskId:'T5',callId:'retry'});
  assert.equal(next.rolledOver, true);
  assert.equal(after.roundNumber, 2);
});

test('仅在未就绪时指出具体路由，普通像素偏差不触发路由诊断', () => {
  assert.equal(routeFeedback([{path:'/apply',problems:[],pixels:1}]), '');
  const hint = routeFeedback(['/apply','/apply','/returns/R001'].map(path => ({path,problems:['未就绪']})));
  assert.match(hint,/\/apply、\/returns\/R001/);
  assert.match(hint,/pathname/);
});

test('控件已对齐但申请卡片底部偏移时提示空消息占位，不改变图像判定', () => {
  const page = {path:'/apply', problems:[], pixels:6128, bounds:[16,404,373,431],
    emptyGaps:[{selector:'.notice', y:415, gap:16}]};
  assert.match(layoutFeedback(page), /\.notice:empty/);
  assert.equal(layoutFeedback({...page, pixels:0}), '');
  assert.equal(layoutFeedback({...page, emptyGaps:[]}), '');
  assert.equal(layoutFeedback({...page, bounds:[16,121,373,150]}), '');
  assert.equal(page.pixels, 6128);
});

test('并发调用跨轮返回时，前一轮回执只修正所属轮次和总额', async t => {
  const runDir = await mkdtemp(join(tmpdir(), 'se-retry-round-'));
  t.after(() => rm(runDir, {recursive:true,force:true}));
  const create = () => new PersistentBudgetStore({runDir, runId:'run-01234567', limits:{roundMaxCalls:1}});
  const store = create();
  await store.init();
  const calls = await Promise.all(['first','second','third'].map(callId => store.reserveCall({taskId:'T5',callId})));
  assert.deepEqual(calls.map(c => c.roundNumber), [1,2,3]);
  const current = {...store.roundUsage};
  await calls[1].settle(null,{rejected:true});
  await calls[0].settle({prompt_tokens:100, completion_tokens:20});
  await calls[2].settle(null);
  assert.deepEqual(store.roundUsage, current);
  const restored = create();
  await restored.init();
  assert.deepEqual(restored.roundUsage, current);
  assert.deepEqual(restored.totalUsage, store.totalUsage);
});

test('仅匹配 RET-001 v1.1 的可复验断点允许续跑，成功记录和其他阶段不允许', () => {
  const run = {status:'failed',currentStage:'review_rework',lastSucceededStage:'coding_selfcheck',
    frozenContract:{specId:'RET-001',specVersion:'v1.1'}};
  assert.equal(canRetryCheckpoint(run,'original'),true);
  assert.equal(canRetryCheckpoint(run,''),false);
  for (const patch of [{status:'delivered'}, {status:'running'}, {frozenContract:{specId:'RET-001',specVersion:'v1.0'}},
    {lastSucceededStage:'contract_freeze'}, {currentStage:'coding_selfcheck'}]) {
    assert.equal(canRetryCheckpoint({...run,...patch},'original'),false);
  }
});
