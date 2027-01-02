import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLayout, checkWorkspace, testPath } from '../runtime/static-check.mjs';
import { refundProtocol, refundFeedback, hasReturnBaseline, alignReturnIdWidth, scenarioRule, architectRule, workerRules, reviewRule, integrationRule } from './generation-rules.mjs';
import { verifyReturnScreens } from '../runtime/ret-visual.mjs';
import { proposeRetRepair, improvesViews } from './ret-ui-repair.mjs';
import { verifyReturnRoutes } from '../runtime/ret-routes.mjs';
import { modelFetch } from '../runtime/model-fetch.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import {
  AGENT_ROLES,
  buildAgentHierarchy,
  decideTopology,
  detectWriteScopeConflicts,
  planExecutionWaves,
} from './topology-router.mjs';
import { freezeContract, parseDesignSpec } from './contract-freeze.mjs';
import { DefectLedger, guardNoTestWeakening } from './defect-ledger.mjs';
import { ReworkEngine, withTransientRetry } from './rework-engine.mjs';
import { assembleTaskContext, buildStructuredHandoff, canReuseVerifiedArtifact } from './context-manager.mjs';
import { PersistentBudgetStore } from './budget-store.mjs';
import { IsolatedWorkspaceExecutor } from '../runtime/workspace-executor.mjs';
import { verifyGeneratedUI, browserFlowRule, browserRequirements, missingAccessChecks } from '../runtime/browser-flow.mjs';
import { runMeasuredLoad, verifyLoadEvidence, sourceDigest } from '../runtime/load-evidence.mjs';
import { parseLoadTarget, loadFixtureRule } from '../runtime/load-check.mjs';
import { bindEvidenceToTestMatrix, matchesCriterion, runNodeTestSuite } from '../runtime/verification-runner.mjs';
import { generateDeliveryDocs, packageAndVerifyCleanDelivery } from './delivery-agent.mjs';

export const PIPELINE_STAGES = Object.freeze([
  { id: 'contract_freeze', label: '1. 规格解析与契约冻结', role: 'architect' },
  { id: 'wbs_routing', label: '2. WBS 依赖图与动态调度', role: 'router' },
  { id: 'coding_selfcheck', label: '3. 真实编码写入与自检', role: 'worker' },
  { id: 'review_rework', label: '4. 独立评审与分级返工', role: 'review' },
  { id: 'real_testing_integration', label: '5. 真实测试与模块集成', role: 'test' },
  { id: 'deploy_deliver', label: '6. 部署验收与干净打包交付', role: 'delivery' },
]);

function failureDetails(result) {
  // Module load errors precede the first "not ok" entry. Keep them and one
  // concise diagnostic per failed case, without long runner-internal stacks.
  const diagnostics = result.stdout.split(/\r?\n(?=not ok |# Subtest:)/)
    .filter(s => /^not ok |^# .*(?:Error:|ERR_)/m.test(s))
    .map(s => s.replace(/^  (?:location|duration_ms|type|failureType):.*$/gm, '')
      .replace(/^  stack: [^\n]*\n((?:    .*\n?){1,2})[\s\S]*/m, '$1')
      .replace(/\n{2,}/g, '\n').slice(0, 900));
  return (diagnostics.join('\n') || result.stdout).slice(0, 6400);
}

// A checkpoint can include workers that failed self-check before their first
// review. Reproduce that result, then let normal review repair it.
export function resumeReviewAction(record, suite, kind) {
  const previous = record.selfTest;
  if (!previous || !suite.total || suite.total !== previous.total) return 'stop';
  if (suite.status === 'passed') {
    return record.reviewPassed && previous.status === 'passed' && kind !== 'frontend' ? 'reuse' : 'review';
  }
  if (!record.reviewPassed && previous.status === 'failed' && suite.status === 'failed' &&
      previous.failed > 0 && previous.failed === suite.failed && previous.passed === suite.passed &&
      previous.exitCode === suite.exitCode) return 'repair';
  return 'stop';
}

// Provide the exact failing statement even when a long model-generated file
// makes a line number in the TAP stack difficult to locate.
export async function assertionContext(executor, result, testFiles) {
  const byFile = new Map();
  const excerpts = [];
  for (const frame of result.stdout.matchAll(/(file:\/\/\/[^\n()]+?\.[cm]?js):(\d+):\d+/g)) {
    const path = testFiles.find(p => executor.resolveSafePath(p).fullPath === fileURLToPath(frame[1]));
    if (!path) continue;
    const line = Number(frame[2]);
    if (excerpts.some(e => e.path === path && e.line === line)) continue;
    if (!byFile.has(path)) byFile.set(path, (await executor.readFileSafe(path)).split(/\r?\n/));
    const lines = byFile.get(path);
    const statement = lines[line - 1];
    if (!statement) continue;
    // Keep the test's setup and callbacks together. For long cases, retain
    // earlier references to a directly asserted variable as diagnostic hints.
    const boundary = /^\s*(?:test|it)\s*\(/;
    let start = line - 1;
    while (start > 0 && !boundary.test(lines[start])) start--;
    let end = line;
    while (end < lines.length && end < line + 4 && !boundary.test(lines[end])) end++;
    const context = lines.slice(Math.max(start, line - 45), end).join('\n').slice(-4200);
    const excerpt = { path, line, statement, context };
    const asserted = /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\(\s*([a-zA-Z_$][\w$]*)\s*,/;
    const variable = statement.match(asserted)?.[1];
    if (variable) {
      const references = [];
      for (let i = line - 2; i >= start && references.length < 8; i--) {
        if (lines[i].match(/[a-zA-Z_$][\w$]*/g)?.includes(variable)) {
          references.unshift({ line: i + 1, source: lines[i].trim().slice(0, 240) });
        }
      }
      excerpt.measurement = { variable, references };
      // Isolate the actions between two observations of the same value. A
      // callback passed to the first invocation need not be used by the next.
      const previous = references.findLast(r => r.source.match(asserted)?.[1] === variable);
      if (previous) {
        const actions = lines.slice(previous.line, line - 1).join('\n');
        const callbacks = references.filter(r => r.line < previous.line)
          .map(r => r.source.match(/^(?:const|let|var)\s+([\w$]+)\s*=.*=>/)?.[1]).filter(Boolean);
        const identifiers = actions.match(/[a-zA-Z_$][\w$]*/g) || [];
        excerpt.measurement.sincePreviousAssertion = {
          previous, actions: actions.slice(-1500),
          callbacksNotReferenced: callbacks.filter(name => !identifiers.includes(name)),
        };
      }
    }
    excerpts.push(excerpt);
    if (excerpts.length === 8) break;
  }
  return excerpts;
}

function parseJsonRobust(raw) {
  const trimmed = String(raw || '').trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(unfenced.slice(start, end + 1));
    }
    throw new Error('模型输出不是完整的 JSON（可能被截断或包含多余文本）');
  }
}

/**
 * 零转义代码块协议解析器：同时兼容 <<<FILE path="...">>>...<<<END_FILE>>> 与标准 JSON，
 * 彻底消除 HTML/CSS/JS 代码写入 JSON 字符串时的引号转义报错。
 */
export function parseCodeBlocksOrJson(raw) {
  const text = String(raw || '');
  const files = [];
  const fileRe = /<<<\s*FILE\s+path\s*=\s*["'“]?([^"'”<>\r\n]+?)["'”]?\s*>{2,3}[ \t]*\r?\n?([\s\S]*?)<<<\s*END_FILE\s*>>>/gi;
  for (const m of text.matchAll(fileRe)) {
    const path = m[1].trim();
    const content = m[2].replace(/^```[\w-]*\r?\n([\s\S]*)\r?\n```\s*$/, '$1').replace(/^\r?\n/, '').replace(/\r?\n$/, '') + '\n';
    if (path && content.trim()) files.push({ path, content });
  }
  if (files.length) {
    if ((text.match(/<<<\s*FILE\s+path\s*=/gi) ?? []).length !== files.length) throw new Error('文件块被截断');
    const summaryMatch = text.match(/<<<SUMMARY>>>([\s\S]*?)<<<END_SUMMARY>>>/);
    const metaMatch = text.match(/<<<META>>>([\s\S]*?)<<<END_META>>>/);
    let meta = {};
    if (metaMatch) {
      try { meta = parseJsonRobust(metaMatch[1]); } catch {}
    }
    return {
      ...meta,
      summary: (summaryMatch ? summaryMatch[1].trim() : meta.summary) || `已生成 ${files.length} 个文件`,
      files,
    };
  }
  if (!/^\s*(?:```(?:json)?\s*)?\{/i.test(text)) throw new Error('缺少完整 FILE/END_FILE 块');
  return parseJsonRobust(text);
}

/**
 * 默认 DeepSeek 调用适配层：
 * - 代码生成阶段使用零转义 <<<FILE>>> 文本协议（不强制 json_object），避免大段 HTML/JS 引号破坏 JSON
 * - 评审等纯结构化阶段使用 json_object
 */
export function createDeepSeekAdapter({ apiKey, model = 'deepseek-flash', endpoint = 'https://api.deepseek.com/chat/completions', fetchImpl = modelFetch }) {
  return async function callModel({ systemPrompt, userPrompt, maxTokens = 12000, expectCodeBlocks = false, signal }) {
    if (!apiKey) {
      throw Object.assign(new Error('未配置 DEEPSEEK_API_KEY，无法调用实时模型生成代码。'), { status: 401 });
    }
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    const payload = {
      model, messages, stream: false, max_tokens: maxTokens, thinking: { type: 'disabled' },
      ...(expectCodeBlocks ? {} : { response_format: { type: 'json_object' } }),
    };
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      signal, body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const hint = res.status === 402 ? '，账户余额不足，请检查当前密钥所属账户的可用余额。' : '';
      throw Object.assign(new Error(`DeepSeek API 请求失败（HTTP ${res.status}）${hint}`), { providerStatus: res.status });
    }
    const body = await res.json();
    const choice = body?.choices?.[0];
    const content = choice?.message?.content;
    try {
      if (choice?.finish_reason === 'length') throw new Error(`输出被截断（上限 ${maxTokens} tokens）`);
      if (typeof content !== 'string' || !content.trim()) throw new Error('模型返回空响应');
      const data = expectCodeBlocks ? parseCodeBlocksOrJson(content) : parseJsonRobust(content);
      return { data, usage: body?.usage, model: body?.model || model };
    } catch (error) {
      throw Object.assign(error, { formatError: true, usage: body?.usage });
    }
  };
}

/**
 * 一键全自动编排引擎：
 * 一份设计规格、一次启动、零次中途人工干预、一个经过真实验证的可运行项目。
 * 同时保留 manualDebug 模式供人工调试。
 */
export class FullAutoOrchestrator {
  constructor({
    runId = 'run-' + randomUUID().slice(0, 8),
    baseRunsDir,
    specText,
    model = 'deepseek-flash',
    apiKey = null,
    llmAdapter = null,
    limits = {},
    manualDebug = false,
    enableVisualCheck = true,
  }) {
    this.runId = runId;
    this.runDir = resolve(baseRunsDir, runId);
    this.workspaceDir = join(this.runDir, 'workspace');
    this.evidenceDir = join(this.runDir, 'evidence');
    this.archivePath = join(this.runDir, `${runId}-deliverable.zip`);

    this.specText = specText;
    this.model = model;
    this.manualDebug = Boolean(manualDebug);
    this.enableVisualCheck = Boolean(enableVisualCheck);

    this.llm = llmAdapter || createDeepSeekAdapter({ apiKey, model });
    // RET-001 v1.1 verifies ten fixed views and five live routes per repair.
    // Allow the extra browser work while respecting any explicit deadline.
    const returnBaseline = hasReturnBaseline(specText);
    const runLimits = returnBaseline && limits.maxDurationMs == null
      ? { ...limits, maxDurationMs:60 * 60 * 1000 } : limits;
    this.budgetStore = new PersistentBudgetStore({ runDir: this.runDir, runId, model, limits:runLimits });
    this.executor = new IsolatedWorkspaceExecutor({ rootDir: this.workspaceDir });
    this.defectLedger = new DefectLedger();
    this.reworkEngine = new ReworkEngine({
      maxTier1Attempts: 2,
      // Spending, call count and no-progress limits remain independent.
      maxTotalReworks: returnBaseline ? 24 : 6,
      maxNoProgress: limits.maxNoProgress ?? 4,
    });

    this.listeners = new Set();
    this.abortController = new AbortController();
    this.paused = false;
    this.pauseWaiters = [];

    this.state = {
      runId,
      status: 'idle', // idle | running | paused | delivered | failed | aborted
      manualDebug: this.manualDebug,
      currentStage: null,
      lastSucceededStage: null,
      stopReason: null,
      recoveryPoint: null,
      stages: Object.fromEntries(PIPELINE_STAGES.map(s => [s.id, { ...s, status: 'pending', startedAt: null, finishedAt: null }])),
      frozenContract: null,
      topologyDecisions: [],
      agentHierarchy: buildAgentHierarchy(null),
      tasks: [],
      dependencies: {},
      waves: [],
      conflictLog: [],
      taskRecords: {},
      testSuites: [],
      visualResult: null,
      testMatrix: [],
      deliveryVerification: null,
      archivePath: null,
      logs: [],
      startedAt: null,
      finishedAt: null,
    };
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(type, payload = {}) {
    const snapshot = this.getSnapshot();
    for (const fn of this.listeners) {
      try { fn({ type, runId: this.runId, payload, state: snapshot }); } catch {}
    }
  }

  log(stage, actor, message, extra = {}) {
    const entry = {
      id: this.state.logs.length + 1,
      at: new Date().toISOString(),
      stage,
      actor,
      message,
      ...extra,
    };
    this.state.logs.push(entry);
    if (this.state.logs.length > 1000) this.state.logs.shift();
    this.emit('log', entry);
  }

  pause(reason = '用户暂停') {
    if (this.state.status !== 'running') return;
    this.paused = true;
    this.state.status = 'paused';
    this.state.stopReason = reason;
    this.state.recoveryPoint = `阶段 ${this.state.currentStage || 'init'}（已持久化断点，可随时继续）`;
    this.log(this.state.currentStage || 'system', 'chief', `已暂停执行：${reason}`);
    this.emit('state');
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.state.status = 'running';
    this.state.stopReason = null;
    this.log(this.state.currentStage || 'system', 'chief', '已从断点恢复自动执行');
    const waiters = this.pauseWaiters.splice(0);
    for (const resolveWait of waiters) resolveWait();
    this.emit('state');
  }

  abort(reason = '用户主动终止') {
    this.paused = false;
    this.state.status = 'aborted';
    this.state.stopReason = reason;
    this.state.recoveryPoint = `阶段 ${this.state.currentStage || 'init'}`;
    this.abortController.abort(new Error(reason));
    const waiters = this.pauseWaiters.splice(0);
    for (const resolveWait of waiters) resolveWait();
    this.log(this.state.currentStage || 'system', 'chief', `执行已终止：${reason}`);
    this.emit('state');
  }

  async #checkPauseOrAbort() {
    if (this.abortController.signal.aborted) {
      throw new Error(this.state.stopReason || '执行已终止');
    }
    if (this.paused) {
      await this.budgetStore.saveCheckpoint(this.getSnapshot());
      await new Promise(resolveWait => this.pauseWaiters.push(resolveWait));
      if (this.abortController.signal.aborted) {
        throw new Error(this.state.stopReason || '执行已终止');
      }
    }
  }

  async #invokeModelWithBudget({ taskId, role, systemPrompt, userPrompt, maxTokens = 12000, expectCodeBlocks = false, formatRetries = 2 }) {
    await this.#checkPauseOrAbort();
    // Optional review observations live outside the generated project. They
    // can guide a repair but cannot write project files or change any gate.
    if (expectCodeBlocks && hasReturnBaseline(this.specText) && /^(?:T\d+|INTEGRATION-)/.test(taskId)) {
      const id = taskId.split('-')[0];
      const diagnosis = await readFile(join(this.runDir, 'review-' + id + '.txt'),'utf8').catch(()=> '');
      if (diagnosis.trim()) {
        this.log(this.state.currentStage, 'review', '补充复核意见 ' + id + '：' + diagnosis.slice(0,180));
        userPrompt = JSON.stringify({...JSON.parse(userPrompt), reviewObservation:diagnosis.slice(0,2800)});
      }
    }
    const invoke = async () => {
      this.abortController.signal.throwIfAborted();
      const reservation = await this.budgetStore.reserveCall({
        callId: `${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        taskId,
        estimatedInputBytes: Buffer.byteLength(systemPrompt + userPrompt, 'utf8'),
        maxTokens,
      });
      if (reservation.rolledOver) {
        this.log(this.state.currentStage, 'chief', `单轮请求限额已满，已在全局预算内自动续跑至第 ${reservation.roundNumber} 轮（累计调用 ${this.budgetStore.totalUsage.calls} 次，费用 ¥${this.budgetStore.snapshot().totalCostYuan}）`);
      }
      // reserveCall checks elapsed time before dispatch. A connection can
      // keep sending whitespace indefinitely, including during res.json().
      const { startedAt, limits } = this.budgetStore;
      const remaining = startedAt + limits.maxDurationMs - Date.now();
      const deadline = new AbortController();
      const signal = AbortSignal.any([this.abortController.signal, deadline.signal]);
      const expired = Object.assign(new Error('等待模型响应已达到本轮总执行时间上限，保留检查点和用量，不重复请求。'),
        { budgetStop:true, code:'MAX_DURATION_EXCEEDED' });
      const timer = remaining <= 2147483647 ? setTimeout(()=>deadline.abort(expired),Math.max(0,remaining)) : null;
      const progress = setTimeout(()=>{
        if (!signal.aborted) this.log(this.state.currentStage,'router',`任务 ${taskId} 已等待模型响应 2 分钟，仍在等待原请求，未重复提交。`);
      },120000);
      let reply;
      try {
        if (remaining<=0) deadline.abort(expired);
        signal.throwIfAborted();
        reply = await this.llm({
          taskId, role, systemPrompt, userPrompt, maxTokens, expectCodeBlocks,
          signal,
        });
      } catch (error) {
        const rejected = [400,401,402,403,404,422,429].includes(error?.providerStatus ?? error?.status);
        await reservation.settle(error.usage, { rejected });
        if (signal.aborted) throw signal.reason;
        throw error;
      } finally {
        clearTimeout(timer);
        clearTimeout(progress);
      }
      await reservation.settle(reply.usage);
      return reply;
    };
    try {
      return await withTransientRetry(
        invoke,
        {
          maxRetries: 2,
          baseDelayMs: 2000,
          onRetry: info => this.log(this.state.currentStage, 'router', `任务 ${taskId} 临时调用失败，第 ${info.attempt} 次退避重试（${info.delayMs}ms）：${info.error}`),
        },
      );
    } catch (error) {
      if (error.formatError && formatRetries > 0) {
        this.log(this.state.currentStage, role, `${taskId} 输出无效，切换 JSON 协议重试：${error.message}`);
        return this.#invokeModelWithBudget({
          taskId, role, maxTokens, formatRetries: formatRetries - 1,
          expectCodeBlocks: false,
          systemPrompt: expectCodeBlocks
            ? systemPrompt.split('<<<SUMMARY>>>')[0] + '\n格式重试。覆盖上述文件块要求，只允许返回 JSON 对象 {"summary":"简述","files":[{"path":"相对路径","content":"完整文件正文"}]}。请正确转义换行和引号。'
            : systemPrompt,
          userPrompt: JSON.stringify({ ...JSON.parse(userPrompt), format: '精简实现，删除冗长注释，严格返回合法完整的 JSON 对象。' }),
        });
      }
      throw error;
    }
  }

  #startStage(stageId) {
    this.state.currentStage = stageId;
    this.state.stages[stageId].status = 'running';
    this.state.stages[stageId].startedAt = new Date().toISOString();
    this.log(stageId, this.state.stages[stageId].role, `开始阶段：${this.state.stages[stageId].label}`);
    this.emit('stage', { stageId, status: 'running' });
  }

  async #finishStage(stageId) {
    this.state.stages[stageId].status = 'done';
    this.state.stages[stageId].finishedAt = new Date().toISOString();
    this.state.lastSucceededStage = stageId;
    await this.budgetStore.saveCheckpoint(this.getSnapshot());
    this.log(stageId, this.state.stages[stageId].role, `完成阶段：${this.state.stages[stageId].label}`);
    this.emit('stage', { stageId, status: 'done' });
  }

  #resumeReady = false;

  async prepareResume() {
    await this.restoreReview();
    await this.budgetStore.init();
    const previous = JSON.parse(await readFile(this.budgetStore.statePath, 'utf8')).budget?.totalUsage;
    const current = this.budgetStore.totalUsage;
    if (!previous || current.calls < previous.calls || current.micros < previous.micros) {
      throw new Error('检查点用量账本不完整，已取消续跑');
    }
    const breaker = this.budgetStore.checkCircuitBreaker();
    if (breaker.tripped) throw new Error(breaker.message);
    this.#resumeReady = true;
  }

  async restoreReview() {
    const saved = JSON.parse(await readFile(join(this.runDir,'run-state.json'),'utf8'));
    const revalidate = saved.currentStage === 'deploy_deliver' && saved.lastSucceededStage === 'real_testing_integration';
    const integration = revalidate || (saved.currentStage === 'real_testing_integration' && saved.lastSucceededStage === 'review_rework');
    const review = saved.currentStage === 'review_rework' && saved.lastSucceededStage === 'coding_selfcheck';
    if (saved.runId !== this.runId || !['failed','aborted'].includes(saved.status) || !(review || integration) ||
        !hasReturnBaseline(this.specText) ||
        saved.frozenContract.rawSpecHash !== parseDesignSpec(this.specText).rawSpecHash) {
      throw new Error('仅可恢复原规格与工作区相符的评审检查点');
    }
    for (const f of saved.frozenContract.contractFiles) {
      if (await this.executor.readFileSafe(f.path) !== f.content) throw new Error('契约变动，不能续跑');
    }
    const integrated = new Set(integration ? saved.integrationFiles : []);
    if (integration) {
      const digest = await readFile(join(this.runDir,'review-digest.txt'),'utf8');
      if (digest !== await sourceDigest(this.executor)) throw new Error('集成源码或测试摘要不符，不能续跑');
      if (!saved.tasks.every(t=>saved.taskRecords[t.id]?.reviewPassed)) throw new Error('模块评审不完整');
    }
    const verified = new Set(integrated);
    for (const task of saved.tasks) {
      const rec = saved.taskRecords[task.id];
      if (!rec.handoff?.files?.length) throw new Error('缺少交接清单');
      for (const f of rec.handoff.files) {
        const code = await this.executor.readFileSafe(f.path);
        if (!rec.files.includes(f.path) || (!integrated.has(f.path) && createHash('sha256').update(code).digest('hex').slice(0,16)!==f.sha256))
          throw new Error('代码变动，不能续跑 ' + f.path);
        verified.add(f.path);
      }
      if (rec.files.some(p=>!verified.has(p))) throw new Error('交接清单不完整');
    }
    for(const path of await this.executor.listFiles()) {
      if (/^(?:src|public|tests?)\//.test(path) && !verified.has(path) &&
          !saved.frozenContract.contractFiles.some(f=>f.path===path)) throw new Error('工作区多出文件 ' + path);
    }
    this.defectLedger = new DefectLedger(saved.defects);
    this.reworkEngine.events = saved.rework.events;
    for (const k of ['startedAt','logs','stages','lastSucceededStage','frozenContract','tasks','taskRecords',
        'dependencies','topologyDecisions','agentHierarchy','waves','conflictLog','testMatrix']) this.state[k]=saved[k];
    this.state.currentStage=saved.currentStage;
    this.state.integrationFiles=saved.integrationFiles;
    this.state.resumedIntegration=integration;
    if (revalidate) {
      this.state.lastSucceededStage='review_rework';
      Object.assign(this.state.stages.deploy_deliver,{status:'pending',startedAt:null,finishedAt:null});
      this.log('real_testing_integration','test','从交付回到集成阶段，追加独立业务页复验，重新运行全量测试、视觉检查及完整压测。');
    }
    this.state.resumedAt=new Date().toISOString();
    this.log(saved.currentStage,'test','重新核对导入规格、契约与 '+verified.size+' 个生成文件，摘要全部一致，保留原用量与缺陷记录。整帧绘制后复验全部像素及测试。');
  }

  /** Start a fresh generation, or explicitly recheck a verified review checkpoint. */
  async run({resumeReview=false}={}) {
    if (resumeReview && !this.#resumeReady) await this.prepareResume();
    this.#resumeReady = false;
    this.state.status = 'running';
    this.state.startedAt ??= new Date().toISOString();
    if (!resumeReview) await this.budgetStore.init();
    await this.executor.init({ clean: !resumeReview });
    await mkdir(this.evidenceDir, { recursive: true });
    this.emit('state');

    let entryServerFile = null;
    let testFiles = [];
    let healthPath = '/health';

    try {
      if (!resumeReview) {
      // ========== Stage 1: 解析设计规格 & Wave 0 冻结公共契约 ==========
      this.#startStage('contract_freeze');
      const parsed = parseDesignSpec(this.specText);

      const wave0Decision = decideTopology({
        stage: 'contract',
        moduleCount: parsed.modules.length,
        taskCount: parsed.modules.length,
        contractFrozen: false,
        contractVerified: false,
      });
      this.state.topologyDecisions.push(wave0Decision);

      // 请求 Architect Agent 生成冻结共享契约源码（如 src/contracts/shared.mjs）
      const contractReply = await this.#invokeModelWithBudget({
        taskId: 'WAVE0-CONTRACT',
        role: 'architect',
        expectCodeBlocks: true,
        systemPrompt: '保持简洁，契约控制在 2500 tokens 以内，禁止冗长示例。' + scenarioRule(this.specText, 'architect') + architectRule + '你是 Architect Agent。根据解析后的设计规格，生成共享公共契约文件（数据常量、错误码、状态机、公共校验与严格 UTC 毫秒时间解析器）。请严格使用如下文件块格式输出（不要使用 JSON 包裹代码）：\n<<<SUMMARY>>>\n简短摘要\n<<<END_SUMMARY>>>\n<<<FILE path="src/contracts/shared.mjs">>>\n完整源码\n<<<END_FILE>>>',
        userPrompt: JSON.stringify({
          specification: this.specText,
          project: parsed.project,
          specId: parsed.specId,
          modules: parsed.modules,
          apis: parsed.apis,
          stateMachines: parsed.stateMachines,
          httpErrorCodes: parsed.httpErrorCodes,
          dataModels: parsed.dataModels,
          constraints: parsed.constraints,
        }),
      });
      const contractFiles = Array.isArray(contractReply.data?.files) ? contractReply.data.files : [];
      if (!contractFiles.length) throw new Error('缺少冻结契约文件');
      for (const f of contractFiles) {
        if (hasReturnBaseline(this.specText) && f.path === 'src/contracts/shared.mjs') {
          f.content += '\n' + refundProtocol.split('\n').map(line => '// ' + line).join('\n') + '\n';
        }
        await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: 'WAVE0-CONTRACT' });
      }
      const contractCheck = await checkWorkspace(this.executor, contractFiles.map(f => f.path));
      if (contractCheck.errors.length) throw new Error(contractCheck.errors.join('；'));
      const frozenContract = freezeContract(parsed, { contractFiles });
      this.state.frozenContract = frozenContract;
      this.state.testMatrix = structuredClone(frozenContract.testMatrix);
      await this.executor.writeFileSafe('docs/frozen-contract.json', JSON.stringify(frozenContract, null, 2), { ownerTaskId: 'WAVE0-CONTRACT' });
      await this.#finishStage('contract_freeze');

      // ========== Stage 2: 生成 WBS、依赖图与动态拓扑路由 ==========
      this.#startStage('wbs_routing');
      const tasks = frozenContract.modules.map((mod, idx) => ({
        id: `T${idx + 1}`,
        moduleId: mod.id,
        title: `${mod.id} · ${mod.title}`,
        kind: mod.kind,
        role: mod.kind === 'verification' ? 'test' : 'worker',
        writeScopes: mod.writeScopes,
        acceptanceIds: mod.acceptanceIds,
        description: mod.description,
        apis: mod.apis,
        functions: mod.functions,
      }));
      const idByModule = new Map(tasks.map(t => [t.moduleId, t.id]));
      const dependencies = {};
      for (const t of tasks) {
        const mod = frozenContract.modules.find(m => m.id === t.moduleId);
        dependencies[t.id] = (mod.dependencies ?? []).map(depMod => idByModule.get(depMod)).filter(Boolean);
      }

      const writeConflicts = detectWriteScopeConflicts(tasks);
      const execDecision = decideTopology({
        stage: 'implementation',
        moduleCount: frozenContract.modules.length,
        taskCount: tasks.length,
        predictedFileCount: tasks.length * 2 + contractFiles.length,
        contractFrozen: true,
        contractVerified: frozenContract.verification.passed,
        writeConflicts,
        maxConcurrency: 4,
      });
      this.state.topologyDecisions.push(execDecision);
      this.state.agentHierarchy = buildAgentHierarchy(execDecision);

      const planned = planExecutionWaves(tasks, dependencies, { maxConcurrency: execDecision.maxConcurrency });
      this.state.tasks = tasks;
      this.state.dependencies = dependencies;
      this.state.waves = planned.waves;
      this.state.conflictLog = planned.conflictLog;
      for (const t of tasks) {
        this.state.taskRecords[t.id] = {
          id: t.id,
          moduleId: t.moduleId,
          status: 'pending',
          attempts: 0,
          verified: false,
          files: [],
          handoff: null,
          contractDigest: frozenContract.digest,
          upstreamDigests: {},
          reworkTier: 1,
          error: null,
        };
      }
      this.log('wbs_routing', 'router', `拓扑决策：${execDecision.topology}（${execDecision.rationale}），共 ${planned.waves.length} 个执行波次。`);
      await this.#finishStage('wbs_routing');

      // ========== Stage 3: 真实编码写入与开发自检（按波次并行/局部串行） ==========
      this.#startStage('coding_selfcheck');
      for (const wave of planned.waves) {
        await this.#checkPauseOrAbort();
        await Promise.all(wave.taskIds.map(taskId => this.#executeCodingTask(taskId)));
      }
      await this.#finishStage('coding_selfcheck');
      }

      // ========== Stage 4: 独立评审与四级分级返工 ==========
      if (!this.state.resumedIntegration) {
      this.#startStage('review_rework');
      for (const task of this.state.tasks) {
        await this.#checkPauseOrAbort();
        if (resumeReview) {
          const rec=this.state.taskRecords[task.id];
          const suite=await runNodeTestSuite(this.executor,rec.testFiles,{
            evidenceDir:this.evidenceDir,timeoutMs:20000,suiteName:task.id+'-resume-'+Date.now()});
          this.log('review_rework','test',task.id+' 检查点重新自检 '+suite.passed+'/'+suite.total);
          const action = resumeReviewAction(rec, suite, task.kind);
          if (action === 'stop') throw new Error(task.id+' 检查点复验失败');
          if (action === 'reuse') continue;
          if (action === 'repair') {
            rec.selfTest.failures = failureDetails(suite);
            rec.selfTest.assertions = await assertionContext(this.executor, suite, rec.testFiles);
            this.log('review_rework','test',task.id+' 复现上次未通过的自检，进入返工，修复后重新自检和独立评审。');
          }
        }
        await this.#reviewAndReworkTask(task.id);
      }
      await this.#finishStage('review_rework');
      }

      // ========== Stage 5: 模块集成、真实测试执行与缺陷闭环 ==========
      this.#startStage('real_testing_integration');
      const integrationResult = await this.#integrateAndTestLoop();
      healthPath = integrationResult.healthPath;
      entryServerFile = integrationResult.entryServerFile;
      testFiles = integrationResult.testFiles;
      await this.#finishStage('real_testing_integration');

      // ========== Stage 6: 本地部署、视觉验收、脱敏打包与干净环境冷启复验 ==========
      this.#startStage('deploy_deliver');
      await this.#deployVerifyAndDeliver({ entryServerFile, healthPath, testFiles });
      await this.#finishStage('deploy_deliver');
      this.state.status = 'delivered';
      this.state.stopReason = '全部阶段与真实验收通过，交付包已通过干净环境冷启验证。';
      this.state.finishedAt = new Date().toISOString();
      await this.budgetStore.saveCheckpoint(this.getSnapshot());
      this.emit('state');
      return this.getSnapshot();
    } catch (error) {
      await this.executor.stopAllServers();
      if (this.state.status !== 'aborted') {
        this.state.status = 'failed';
        this.state.stopReason = error?.message || String(error);
        this.state.recoveryPoint = `阶段 ${this.state.currentStage || 'init'}（最后成功阶段：${this.state.lastSucceededStage || '无'}）`;
        if (this.state.currentStage && this.state.stages[this.state.currentStage]) {
          this.state.stages[this.state.currentStage].status = 'failed';
        }
        // 生成诚实失败报告
        if (this.state.frozenContract) {
          await generateDeliveryDocs(this.executor, {
            frozenContract: this.state.frozenContract,
            testMatrix: this.state.testMatrix,
            testSuites: this.state.testSuites,
            visualResult: this.state.visualResult,
            defectLedger: this.defectLedger,
            reworkEvents: this.reworkEngine.events,
            budgetSnapshot: this.budgetStore.snapshot(),
            entryServerFile,
            succeeded: false,
            failureContext: {
              lastSucceededStage: this.state.lastSucceededStage,
              reason: this.state.stopReason,
              recoveryPoint: this.state.recoveryPoint,
            },
          }).catch(() => {});
        }
      }
      this.state.finishedAt = new Date().toISOString();
      this.log(this.state.currentStage || 'system', 'chief', `流程终止：${this.state.stopReason}`);
      if (['real_testing_integration','deploy_deliver'].includes(this.state.currentStage)) {
        await writeFile(join(this.runDir,'review-digest.txt'),await sourceDigest(this.executor),'utf8');
      }
      await this.budgetStore.saveCheckpoint(this.getSnapshot()).catch(() => {});
      this.emit('state');
      return this.getSnapshot();
    }
  }

  #guardWrite(file, owner) {
    const path = file.path.toLowerCase();
    if (path.startsWith('evidence/') || /^docs\/load-/.test(path)) throw new Error('验收证据由引擎生成，禁止写入 ' + file.path);
    if (path.startsWith('src/contracts/') || path === 'docs/frozen-contract.json' ||
        this.state.frozenContract.contractFiles.some(f => f.path.toLowerCase() === path)) {
      throw new Error(`禁止覆盖冻结契约 ${file.path}`);
    }
    if (owner) {
      for (const rec of Object.values(this.state.taskRecords)) {
        if (rec.id !== owner && rec.files.some(p => p.toLowerCase() === path)) throw new Error(`禁止覆盖 ${rec.id} 文件 ${path}`);
      }
    }
    if (hasReturnBaseline(this.specText) && !testPath.test(path)) {
      const aligned = alignReturnIdWidth(file, this.state.frozenContract.contractFiles);
      if (aligned !== file.content) {
        file.content = aligned;
        this.log(this.state.currentStage,'review',file.path+' 按冻结契约对齐首单 R001 的序号位数，重新执行自检和验收。');
      }
    }
  }

  async #readSources(paths) {
    return Promise.all(paths.map(async path => ({ path, content: await this.executor.readFileSafe(path) })));
  }

  async #executeCodingTask(taskId, { reworkInstruction = '', role = 'worker', tier = 1 } = {}) {
    const task = this.state.tasks.find(t => t.id === taskId);
    const rec = this.state.taskRecords[taskId];
    const depIds = this.state.dependencies[taskId] ?? [];
    const upstreamDigests = Object.fromEntries(
      depIds.map(id => [id, this.state.taskRecords[id]?.handoff?.files?.map(f => f.sha256).join(',') || '']),
    );

    if (!reworkInstruction && canReuseVerifiedArtifact(rec, { contractDigest: this.state.frozenContract.digest, upstreamDigests })) {
      this.log('coding_selfcheck', 'router', `任务 ${taskId} 契约与前置未变，直接复用已验证产物。`);
      return;
    }

    rec.status = 'running';
    rec.attempts += 1;
    rec.reworkTier = tier;
    rec.error = null;
    this.emit('task', { taskId, status: 'running' });

    const directHandoffs = depIds.map(id => this.state.taskRecords[id]?.handoff).filter(Boolean);
    const existingFiles = [];
    for (const filePath of rec.files) {
      try {
        existingFiles.push({ path: filePath, content: await this.executor.readFileSafe(filePath) });
      } catch {}
    }

    const assembled = assembleTaskContext({
      frozenContract: this.state.frozenContract,
      task,
      directHandoffs,
      reworkHistory: reworkInstruction ? [reworkInstruction] : [],
      existingFiles,
      tokenBudget: 48000,
    });

    let files = [];
    let reply = null;
    let extraGuardNote = '';
    for (let guardTry = 0; guardTry < 3; guardTry++) {
      reply = await this.#invokeModelWithBudget({
        taskId,
        role,
        expectCodeBlocks: true,
        maxTokens: task.kind === 'frontend' || (task.moduleId === 'M4' && hasReturnBaseline(this.specText)) ? 30000 : 18000,
        systemPrompt: workerRules(task, hasReturnBaseline(this.specText) && task.kind === 'frontend' ? 1 : tier) + scenarioRule(this.specText, task.kind, task.moduleId) + `\n你是 ${AGENT_ROLES[role]?.name || 'Worker Agent'}。严格依据冻结契约与验收标准编写可运行的真实项目文件及自检测试。禁止占位代码，禁止修改无关模块，禁止删除或减少已有测试用例。请严格使用如下零转义文件块格式输出（每个文件一个 <<<FILE>>> 块，禁止用 JSON 包裹 HTML/CSS/JS 代码）：\n<<<SUMMARY>>>\n工作摘要\n<<<END_SUMMARY>>>\n<<<FILE path="src/...">>>\n完整文件内容\n<<<END_FILE>>>`,
        userPrompt: JSON.stringify({
          ...assembled.context,
          specification: this.specText,
          taskDetails: task.description,
          failedAssertions: rec.selfTest?.assertions,
          reworkInstruction: [reworkInstruction, extraGuardNote].filter(Boolean).join('\n') || undefined,
        }),
      });
      files = Array.isArray(reply.data?.files) ? reply.data.files : [];
      if (!files.length) {
        extraGuardNote = '上一轮未输出任何 <<<FILE>>> 文件块，请输出完整修改文件。';
        continue;
      }
      try {
        const candidate = new Map(existingFiles.map(f => [f.path, f]));
        for (const f of files) {
          f.path = this.executor.resolveSafePath(f.path).rel;
          this.#guardWrite(f, taskId);
          candidate.set(f.path, f);
          if (testPath.test(f.path)) {
            const before = existingFiles.find(x => x.path === f.path)?.content;
            guardNoTestWeakening(before, f.content, f.path);
          }
        }
        const issues = checkLayout([...candidate.values()], task.kind === 'frontend', this.state.frozenContract.contractFiles);
        if (issues.length) throw new Error(issues.join('；'));
        extraGuardNote = '';
        break;
      } catch (guardErr) {
        this.log('coding_selfcheck', 'review', `任务 ${taskId} 触发写入检查，自动要求补回用例并重试（${guardTry + 1}/3）：${guardErr.message}`);
        extraGuardNote = `上一轮提交被写入检查拦截：${guardErr.message}。必须完整保留原有全部测试用例（数量不得减少，禁止 skip/only），请按检查结果重发完整文件！`;
        if (guardTry === 2) throw guardErr;
      }
    }
    if (!files.length) throw new Error(`任务 ${taskId} 未生成任何代码文件`);
    await this.#writeAndCheckTask(taskId, files, role, upstreamDigests, reply.data?.summary);
  }

  async #writeAndCheckTask(taskId, files, role, upstreamDigests, summary) {
    const task = this.state.tasks.find(t => t.id === taskId);
    const rec = this.state.taskRecords[taskId];
    const written = [];
    for (const f of files) {
      await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: taskId });
      written.push({ path: f.path, content: f.content });
    }

    rec.files = [...new Set([...rec.files, ...written.map(f => f.path)])];
    rec.testFiles = rec.files.filter(p => testPath.test(p));
    rec.staticCheck = await checkWorkspace(this.executor, rec.files, {
      frontend: task.kind === 'frontend', contracts: this.state.frozenContract.contractFiles,
    });
    rec.selfTest = null;
    if (rec.staticCheck.errors.length) {
      this.log(this.state.currentStage, role, `任务 ${taskId} 静态自检失败：${rec.staticCheck.errors.join('；')}`);
      if (rec.attempts === 1) {
        return this.#executeCodingTask(taskId, {
          reworkInstruction: '静态自检失败。请同步修复：' + rec.staticCheck.errors.join('；'),
        });
      }
    }
    rec.upstreamDigests = upstreamDigests;
    rec.contractDigest = this.state.frozenContract.digest;

    // 开发自检：若任务生成了测试文件，立即在隔离工作区真实运行 node --test，确保实现与自检测试一致
    let selfTestResult = null;
    if (rec.testFiles.length && rec.staticCheck.status === 'passed') {
      selfTestResult = await runNodeTestSuite(this.executor, rec.testFiles, {
        evidenceDir: this.evidenceDir,
        timeoutMs: 20000,
        suiteName: `${taskId.toLowerCase()}-selfcheck-${rec.attempts}`,
      });
      rec.selfTest = {
        status: selfTestResult.status,
        passed: selfTestResult.passed,
        failed: selfTestResult.failed,
        total: selfTestResult.total,
        exitCode: selfTestResult.exitCode,
        stderr: selfTestResult.stderr.slice(0, 1200),
        failures: selfTestResult.status === 'failed' ? failureDetails(selfTestResult) : '',
        assertions: selfTestResult.status === 'failed' ? await assertionContext(this.executor, selfTestResult, rec.testFiles) : [],
        evidencePath: selfTestResult.evidencePath,
        missingIds: task.acceptanceIds.filter(id => !selfTestResult.cases.some(c =>
          c.ok && !c.skipped && matchesCriterion(c.name, id))),
        unlabelled: selfTestResult.cases.filter(c => c.ok && task.acceptanceIds.length &&
          !this.state.testMatrix.some(r => matchesCriterion(c.name, r.acId))).map(c => c.name),
      };
      this.log('coding_selfcheck', role, `任务 ${taskId} 自检测试：${selfTestResult.passed}/${selfTestResult.total} 通过（exit=${selfTestResult.exitCode}）`);
    }

    rec.handoff = buildStructuredHandoff({
      taskId,
      role,
      files: await this.#readSources(rec.files),
      summary: summary || `${task.title} 已写入 ${written.length} 个文件`,
      testResult: selfTestResult,
      contractDigest: this.state.frozenContract.digest,
    });
    rec.status = 'done';
    this.log('coding_selfcheck', role, `任务 ${taskId} 已写入 ${written.length} 个文件：${written.map(f => f.path).join('、')}`);
    this.emit('task', { taskId, status: 'done' });
  }

  async #checkBaseline(folder, server) {
    const dir = folder === 'fixed-delivery' ? this.evidenceDir : join(this.evidenceDir, folder);
    const result = await verifyReturnScreens(this.executor, dir, server);
    this.log(this.state.currentStage, 'test', 'AC-09 · Windows 固定数据逐像素比对 ' +
      result.passed + '/' + result.total + ' 张一致（' + folder + '）');
    if (result.feedback) return { result, matchedViews:result.passed, error: 'AC-09 固定视图逐像素比对未通过。按基准尺寸修正组件和样式，保留所有操作、数据请求和测试。差异矩形为 x1,y1,x2,y2。\n' + result.feedback };
    if (server) await this.executor.writeFileSafe('evidence/ret-visual.json', JSON.stringify(result,null,2));
    return { screenshots: result.pages.map(p => join(dir,p.name)),
      observation:{passed:result.passed,total:result.total,environment:result.environment,
        screens:result.pages.map(p=>({name:p.name,pixels:p.pixels,problems:p.problems,sha256:p.sha256}))} };
  }

  async #reviewAndReworkTask(taskId) {
    const task = this.state.tasks.find(t => t.id === taskId);
    const rec = this.state.taskRecords[taskId];
    const tried = new Set();

    for (let round = 0; round <= this.reworkEngine.maxTotalReworks; round++) {
      await this.#checkPauseOrAbort();
      const files = [];
      for (const p of rec.files) {
        files.push({ path: p, content: await this.executor.readFileSafe(p) });
      }
      const candidateHash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);

      const localFailures = [...rec.staticCheck.errors];
      let currentVisualEvidence;
      let matchedViews;
      let layoutDiagnosis = '';
      if (!localFailures.length && task.kind === 'frontend' && hasReturnBaseline(this.specText)) {
        const comparison = await this.#checkBaseline('fixed-' + taskId + '-' + rec.attempts + '-' + Date.now());
        if (comparison.result && rec.selfTest?.status === 'passed' && !tried.has(candidateHash) && tried.size < 3 &&
            round < this.reworkEngine.maxTotalReworks) {
          const patch = proposeRetRepair(files, comparison.result.pages);
          if (patch.length) {
            tried.add(candidateHash);
            const preview = new Map(files.map(f=>[f.path,f.content]));
            for (const f of patch) {
              this.#guardWrite(f,taskId);
              preview.set(f.path,f.content);
            }
            const checked = await verifyReturnScreens({readFileSafe:path=>preview.get(path)},
              join(this.evidenceDir,'preview-'+taskId+'-'+candidateHash));
            if (improvesViews(comparison.result,checked)) {
              const summary = '按实测修正界面，预检从 '+comparison.matchedViews+' 提高到 '+checked.passed+'/10，写入后重新自检和比对。';
              this.log('review_rework','worker',summary);
              rec.attempts++;
              await this.#writeAndCheckTask(taskId,patch,'worker',rec.upstreamDigests,summary);
              continue;
            }
          }
        }
        currentVisualEvidence = comparison.observation;
        matchedViews = comparison.matchedViews ?? comparison.observation?.passed;
        if (comparison.error) localFailures.push(comparison.error);
        // Measurements alone may send the worker in circles, especially if a
        // single extra control affects several views. Diagnose against the
        // current files. Only the actual screenshot suite can clear a blocker.
        if (comparison.error && rec.attempts % 3 === 0 && rec.attempts < this.reworkEngine.maxTotalReworks) {
          const analysis = await this.#invokeModelWithBudget({
            taskId: taskId + '-LAYOUT-' + rec.attempts, role: 'review', maxTokens: 1800,
            systemPrompt: '你是独立前端诊断员。根据真实截图测量、选择器和当前源码逐项解释偏差，箭头左为当前值，右为目标。按卡片纵向盒模型累加 padding、行高、gap 和 margin，找出实际生效的 CSS 规则或多余的 DOM。只建议最小修复，点名选择器、当前值和目标值，不得破坏已通过的视图、重试、冲突刷新、权限和交互。不允许调整验收、替换图片或绝对定位。返回 JSON {"repair":"具体建议"}。',
            userPrompt: JSON.stringify({ specification:this.specText, feedback:comparison.error,
              files:files.filter(f => f.path.startsWith('public/')) }),
          });
          layoutDiagnosis = String(analysis.data?.repair || '').slice(0,1600);
          if (layoutDiagnosis) this.log('review_rework','review','独立布局诊断：'+layoutDiagnosis.slice(0,240));
        }
      }
      if (rec.staticCheck.status === 'passed' && !rec.selfTest) {
        localFailures.push('缺少可执行的任务自检。请补充 *.test.mjs，导入并实际执行本任务的实现，逐条验证验收条件。');
      }
      if (rec.selfTest?.unlabelled?.length) {
        localFailures.push('只修改以下用例的名称，逐条添加对应验收编号，保留断言：' + rec.selfTest.unlabelled.join('、'));
      }
      if (rec.selfTest && rec.selfTest.status !== 'passed') {
        localFailures.push(`自检失败 exit=${rec.selfTest.exitCode}：${rec.selfTest.stderr}\n${rec.selfTest.failures}`);
      } else if (task.acceptanceIds.length && rec.selfTest?.missingIds?.length === task.acceptanceIds.length && !rec.selfTest.unlabelled?.length) {
        localFailures.push('自检没有验证本任务的任何验收条件，请补充本任务的行为测试：' + task.acceptanceIds.join('、'));
      }
      const reviewReply = localFailures.length ? null : await this.#invokeModelWithBudget({
        taskId: `${taskId}-REVIEW`,
        role: 'review',
        systemPrompt: reviewRule + '你是独立 Review Agent。逐项对照冻结契约、验收标准、自检测试结果与真实文件内容。\n规则：\n1. 仅对真正违反冻结契约、遗漏 AC 或导致自检测试失败的阻塞性问题标注 severity:"blocker" 并要求修改（changes_requested）。\n2. 风格建议、未在规格中要求的额外字段或命名偏好标注 severity:"minor"，不得阻断通过（若无 blocker，必须判 verdict:"pass"）。\n3. 严禁虚构规格未要求的新约束。\n严格返回 JSON：{"verdict":"pass|changes_requested","summary":"...","defects":[{"severity":"blocker|minor","description":"...","requirement_ids":["AC-01"],"defect_type":"code_defect|test_defect|contract_conflict|spec_ambiguity","files":["..."],"fix_suggestion":"..."}]}',
        userPrompt: JSON.stringify({
          frozenContract: {
            version: this.state.frozenContract.version,
            digest: this.state.frozenContract.digest,
            technicalDecisions: this.state.frozenContract.technicalDecisions,
          },
          task,
          specification: this.specText,
          sharedContract: this.state.frozenContract.contractFiles,
          previousBlockers: this.defectLedger.openDefects().filter(d => d.target_task === taskId).map(d => {
            if (currentVisualEvidence?.passed===10 && /差异[像素 ]*\d+|逐像素比对未通过/.test(d.description) &&
                !/AC-10/.test(d.description)) {
              return d.defect_id+' 基准图片历史差异，请审查 currentVisualEvidence 中十张复验图的像素差和布局问题列表。';
            }
            return d.description;
          }),
          currentVisualEvidence,
          evidenceNote:currentVisualEvidence ? 'previousBlockers 是历史故障。currentVisualEvidence 是本轮当前代码在已锁定的十张基准上逐像素实测结果，请据此独立核验视觉差异，另审查最新交互行为。' : undefined,
          selfTest: rec.selfTest ?? null,
          files,
        }),
      });

      const verdict = reviewReply?.data?.verdict;
      const allDefects = Array.isArray(reviewReply?.data?.defects) ? reviewReply.data.defects : [];
      const blockingDefects = allDefects.filter(d => d?.severity !== 'minor');
      const onlyMinor = allDefects.length > 0 && !blockingDefects.length;
      if (!localFailures.length && !blockingDefects.length && (verdict === 'pass' || onlyMinor)) {
        for (const d of this.defectLedger.openDefects().filter(d => d.target_task === taskId)) {
          this.defectLedger.closeDefect(d.defect_id, {
            verificationEvidence: `独立 Review Agent 复核通过（candidate=${candidateHash}${rec.selfTest ? `, selfTest=${rec.selfTest.passed}/${rec.selfTest.total}` : ''}）：${reviewReply.data?.summary || 'ok'}`,
            verifiedBy: 'review',
            testPassed: true,
          });
        }
        rec.reviewPassed = true;
        this.reworkEngine.recordProgress(taskId, '独立评审通过');
        this.log('review_rework', 'review', `任务 ${taskId} 独立评审通过。`);
        return;
      }

      rec.reviewPassed = false;
      // 登记拆分后的阻塞缺陷（若自检失败也一并登记）
      const defectsToRecord = [
        ...blockingDefects,
        ...localFailures.map(description => ({
          description, requirement_ids: task.acceptanceIds, defect_type: 'code_defect',
          files: rec.files, fix_suggestion: '对齐关联文件、静态路径和自检断言，并清理测试句柄。',
        })),
      ];
      const recorded = this.defectLedger.recordDefects(
        (defectsToRecord.length ? defectsToRecord : [{ description: reviewReply?.data?.summary || '评审未通过', files: rec.files }])
          .map(d => ({ ...d, target_task: taskId })),
      );

      const decision = this.reworkEngine.decideNextAction({
        taskId,
        stage: 'review_rework',
        error: new Error(recorded.map(d => d.description).join('；')),
        failedCases: recorded.map(d => d.description.slice(0, 160)),
        candidateContentHash: candidateHash,
        matchedViews,
      });

      this.log('review_rework', decision.role, `${decision.tierLabel}：${decision.reason}`);
      const disputes = this.defectLedger.openDefects().filter(d => d.target_task === taskId);
      if (decision.tier >= 3 && !localFailures.length && rec.selfTest?.status === 'passed' &&
          recorded.every(d => d.defect_type === 'spec_ambiguity') &&
          disputes.every(d => d.status === 'fixed_pending_verify' || d.defect_type === 'spec_ambiguity')) {
        rec.reviewDeferred = true;
        this.log('review_rework', 'chief', `任务 ${taskId} 静态与自检通过，规格争议移交真实验收，保留未核销记录。`);
        return;
      }
      if (decision.action === 'circuit_break' || decision.action === 'halt_fatal') {
        throw new Error(decision.reason);
      }

      for (const d of recorded) {
        this.defectLedger.markInRework(d.defect_id, {
          owner_agent: decision.role,
          escalation_tier: decision.tier,
          note: decision.reason,
        });
      }

      let refundDiagnosis = '';
      if (task.moduleId === 'M4' && hasReturnBaseline(this.specText) && rec.selfTest?.status === 'failed') {
        refundDiagnosis = refundFeedback(files);
        if (decision.tier >= 2) {
          const result = await this.#invokeModelWithBudget({
            taskId: taskId + '-DIAGNOSE-' + round, role: 'review', maxTokens: 2200,
            systemPrompt: '独立诊断退款失败。逐条跟踪测试夹具实参、工厂解构、渠道返回、状态迁移版本和重复事件。指出首处不一致的代码及最小修复，区分错误测试假设与业务缺陷。禁止删测、放宽断言或改契约。返回 JSON {"repair":"逐项根因及修改位置，限600字"}。',
            userPrompt: JSON.stringify({files, contract:this.state.frozenContract.contractFiles, failures:rec.selfTest.failures, assertions:rec.selfTest.assertions, refundDiagnosis}),
          });
          refundDiagnosis += '\n' + String(result.data?.repair || '').slice(0,1800);
        }
        if (refundDiagnosis) this.log('review_rework','review','退款诊断：' + refundDiagnosis.slice(0,500));
      }
      const reworkPrompt = [
        refundDiagnosis,
        `[${decision.tierLabel}] 请逐条修复以下阻塞缺陷（若调整了导出函数名或签名，必须同步更新对应的 *.test.mjs 文件并确保全部自检用例通过）：`,
        ...recorded.map(d => `- ${d.defect_id} (${d.defect_type}): ${d.description} | 建议：${d.fix_suggestion || '按冻结契约修正'}`),
        layoutDiagnosis ? '独立布局诊断（以当前测量为准）：' + layoutDiagnosis : '',
        decision.tier >= 2 ? '请先分析根因，不要重复上一版相同改法，确保实现、注释、正则与自检测试完全一致。' : '',
      ].filter(Boolean).join('\n');

      const execRole = decision.tier === 1 ? 'worker' : decision.tier === 2 ? 'lead_dev' : 'chief';
      await this.#executeCodingTask(taskId, { reworkInstruction: reworkPrompt, role: execRole, tier: decision.tier });
      for (const d of recorded) {
        this.defectLedger.markFixedPendingVerify(d.defect_id, { files: rec.files, fixSummary: `${execRole} 已提交修复` });
      }
    }
    throw new Error(`任务 ${taskId} 评审返工轮次耗尽仍未通过`);
  }

  async #integrateAndTestLoop() {
    const entryServerFile = 'src/server.mjs';
    const healthPath = '/health';
    const frozen = this.state.frozenContract;
    const loadTarget = parseLoadTarget(this.specText);
    const workerTests = Object.values(this.state.taskRecords).flatMap(rec => rec.testFiles);
    let feedback = [];
    let failedAssertions = [];
    let tier = 1;
    let defects = [];

    for (let attempt = 1; attempt <= this.reworkEngine.maxTotalReworks + 1; attempt++) {
      await this.#checkPauseOrAbort();
      const paths = await this.executor.listFiles();
      // Keep evidence on disk and run every test. Do not resend large generated
      // reports or passing module tests on every integration request.
      const ret = hasReturnBaseline(this.specText);
      const sources = await this.#readSources(paths.filter(p => /\.(?:[cm]?js|html|css|json)$/i.test(p) && !p.startsWith('docs/') &&
        (!ret || (!p.startsWith('evidence/') && (!workerTests.includes(p) || failedAssertions.some(a => a.path === p))))));
      let diagnosis;
      const diagnoseBrowser = tier >= 2 && hasReturnBaseline(this.specText) &&
        feedback.some(m => /双视口检查失败|独立业务页面|服务及压测预检/.test(m));
      if (diagnoseBrowser || (failedAssertions.length && (tier >= 2 || failedAssertions.some(a => a.measurement)))) {
        const analysis = await this.#invokeModelWithBudget({
          taskId: `INTEGRATION-DIAGNOSE-${attempt}`, role: 'review', maxTokens: ret ? 2600 : 1800,
          systemPrompt: '独立诊断。根据失败行，逐步推导测试输入、初始化、调用路径和实际值来源。核对测试夹具中的初始状态和外部依赖，区分断言假设与实现错误。若有 measurement，逐次列出操作实际传入的回调和它能否更新被断言的变量。重点核对 sincePreviousAssertion 中两次断言之间的 actions，检查 callbacksNotReferenced 中的计数回调是否被换成了不计数的函数。先假设实现完全正确，验证测试本身能否产生期望值。不得无证据推定异步时序错误。禁止删除或放宽断言。返回 JSON {"rootCause":"...","affectedFiles":[],"repair":"...","invariants":[]}。',
          userPrompt: JSON.stringify({
            specification: this.specText, feedback,
            outputLimit: ret ? '简短 JSON，总计不超过450字，不要复述代码。' : undefined,
            browserInvestigation: diagnoseBrowser ? '对照当前 tests/browser-flow.json、DOM、角色与服务端调用链。逐条检查直至最后一步。明确当前视口、选择器、网络响应与期望状态；核对批准或核款是否用到了 Map 替换前的对象、合同签名、身份和版本。给出可执行的最小改动，不准跳过接口或弱化断言。' : undefined,
            sources: sources.filter(f => !testPath.test(f.path) || failedAssertions.some(x => x.path === f.path)),
            failedAssertions,
          }),
        });
        diagnosis = analysis.data;
        this.log('real_testing_integration', 'review', `独立定位：${String(diagnosis.rootCause || '').slice(0, 350)}`);
      }
      const recheck = attempt === 1 && this.state.resumedIntegration;
      const reply = recheck ? null : await this.#invokeModelWithBudget({
        taskId: attempt === 1 ? 'INTEGRATION-ASSEMBLE' : `INTEGRATION-FIX-${attempt - 1}`,
        role: attempt === 1 ? 'integration' : tier >= 3 ? 'chief' : 'lead_dev',
        expectCodeBlocks: true,
        maxTokens: 30000,
        systemPrompt: [scenarioRule(this.specText, 'integration'), integrationRule, loadFixtureRule(loadTarget),
          this.enableVisualCheck ? browserFlowRule(this.specText, frozen.apis) : '',
          this.enableVisualCheck && browserRequirements(this.specText, frozen.apis).inject
            ? '浏览器先于集成测试执行，已提供 evidence/visual.json。双故障用例必须读取其中 viewports.find(v=>v.width===390).interactiveResult.injection.blocked 和 restored 的 buttonClickable、occludedBy 来检验遮挡和恢复。只读取，禁止在生成文件里写入此证据。' : '',
          attempt > 1 ? '已有集成失败，请根据实际报错只输出需要修复的文件。禁止删除、跳过或弱化断言，保留已有编号与用例。' : '',
          diagnoseBrowser ? '先核对 diagnosis 根因，尤其是选择器、角色、实际响应和跨模块写入后的状态。修改产生错误的代码和关联计划，禁止仅增加等待、静态伪造新状态或复用上轮失败实现。' : '',
        ].join('\n'),
        userPrompt: JSON.stringify({
          specification: this.specText, tier, feedback,
          acceptanceCriteria: frozen.acceptanceCriteria,
          requiredHttpRoutes: frozen.apis,
          workspaceFiles: sources,
          moduleTestPaths: ret ? workerTests : undefined,
          handoffs: Object.values(this.state.taskRecords).map(r => r.handoff),
          pendingReview: this.defectLedger.openDefects().filter(d => d.target_task !== 'INTEGRATION-FIX').map(d => d.description),
          failedAssertions, diagnosis,
        }),
      });

      feedback = [];
      failedAssertions = [];
      const files = reply?.data?.files ?? [];
      if (!recheck) try {
        if (!files.length) throw new Error('集成未输出文件块');
        for (const f of files) {
          f.path = this.executor.resolveSafePath(f.path).rel;
          this.#guardWrite(f);
          if (testPath.test(f.path)) {
            const before = paths.includes(f.path) ? await this.executor.readFileSafe(f.path) : '';
            guardNoTestWeakening(before, f.content, f.path);
          }
        }
        const errors = checkLayout(files, false, frozen.contractFiles);
        if (errors.length) throw new Error(errors.join('；'));
        for (const f of files) await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: 'integration' });
        this.state.integrationFiles = [...new Set([...(this.state.integrationFiles ?? []), ...files.map(f => f.path)])];
        for (const d of defects) this.defectLedger.markFixedPendingVerify(d.defect_id, { fixSummary: reply.data.summary });
      } catch (error) {
        feedback.push(error.message);
      }

      const all = await this.executor.listFiles();
      const integrationTests = all.filter(p => testPath.test(p) && !workerTests.includes(p));
      const testFiles = [...new Set([...workerTests, ...integrationTests])];
      const check = await checkWorkspace(this.executor, all.filter(p => /\.(?:m?js|html)$/i.test(p)), { contracts: frozen.contractFiles });
      feedback.push(...check.errors);
      for (const path of [entryServerFile, 'package.json']) if (!all.includes(path)) feedback.push(`缺少 ${path}`);
      if (!integrationTests.length) feedback.push('缺少独立集成测试 tests/acceptance.test.mjs');

      this.state.testSuites = [];
      this.state.visualResult = null;
      this.state.testMatrix = structuredClone(frozen.testMatrix);
      // Only run code after structural checks. A failed interactive plan must
      // not hide independent HTTP and regression failures from the next repair.
      const canExecute = feedback.length === 0;
      if (canExecute) {
        const requirements = browserRequirements(this.specText, frozen.apis);
        let fixedPagesReady = false;
        if (!this.enableVisualCheck && (requirements.flow || requirements.inject)) {
          throw new Error('规格要求浏览器实测，不能跳过页面流程或遮挡验证');
        }
        if (this.enableVisualCheck) {
          try {
            const srv = await this.executor.startServer({ name:'integration', entryFile:entryServerFile, healthPath });
            const visual = await verifyGeneratedUI({
              url: srv.url, spec: this.specText, apis: frozen.apis, executor: this.executor,
              evidenceDir: join(this.evidenceDir, 'browser-' + attempt),
            });
            this.state.visualResult = visual;
            if (hasReturnBaseline(this.specText)) {
              const comparison = await this.#checkBaseline('fixed-integration-' + attempt, srv.url);
              if (comparison.error) feedback.push(comparison.error);
              else fixedPagesReady = true;
            }
            if (visual.status === 'not_executed') throw new Error(visual.reason || '缺少浏览器');
            if (visual.status !== 'passed') feedback.push('双视口检查失败：' + (visual.reason || JSON.stringify(visual.viewports)));
          } catch (error) {
            feedback.push('双视口检查失败：' + error.message);
          } finally {
            await this.executor.stopServer('integration');
          }
        }
        // The five independent routes use a fresh server and no browser-flow
        // selectors. Check them even when the homepage's mobile script failed.
        if (fixedPagesReady) {
          try {
            const folder=join(this.evidenceDir,'route-test-'+Date.now());
            const report=await verifyReturnRoutes(this.executor,folder);
            this.log('real_testing_integration','test','五个独立业务页实测 '+(report.passed?'通过':report.errors.join('；')));
            if (!report.passed) feedback.push('独立业务页面浏览器实测失败：'+report.errors.join('；'));
            else await this.executor.writeFileSafe('evidence/route-test.json',JSON.stringify(report,null,2));
          } catch(error) { feedback.push('独立业务页面检查失败：'+error.message); }
        }
        // Probe the load fixture on a fresh instance. UI actions must not seed
        // or consume any of the orders needed by the load test.
        if (loadTarget || !this.enableVisualCheck) {
          try {
            const srv = await this.executor.startServer({ name:'preflight', entryFile:entryServerFile, healthPath });
            if (loadTarget) {
              const check = await runMeasuredLoad({ executor:this.executor, url:srv.url, spec:this.specText,
                apis:frozen.apis, signal:this.abortController.signal, preflight:true });
              this.log('real_testing_integration', 'test', '压测首次请求与重放预检通过，共 ' + check.requests + ' 次');
            }
          } catch (error) {
            feedback.push('服务及压测预检：' + error.message);
          } finally {
            await this.executor.stopServer('preflight');
          }
        }
      }
      if (canExecute) {
        const diagnosticOnly = feedback.length > 0;
        const groups = [['integration', integrationTests]];
        if (workerTests.length) groups.push(['regression', workerTests]);
        for (const [name, group] of groups) {
          const suite = await runNodeTestSuite(this.executor, group, {
            evidenceDir: this.evidenceDir, suiteName: `${name}-run-${attempt}`, timeoutMs: 45000,
            apis: name === 'integration' ? frozen.apis : [],
          });
          this.state.testSuites.push(suite);
          this.log('real_testing_integration', 'test', `${name} 第 ${attempt} 轮：${suite.passed}/${suite.total} 通过，exit=${suite.exitCode}`);
          if (suite.status !== 'passed') {
            feedback.push(`${name} exit=${suite.exitCode} ${suite.stderr.slice(0, 1000)}\n${failureDetails(suite)}`);
            failedAssertions.push(...await assertionContext(this.executor, suite, group));
          }
          const unnamed = suite.cases.filter(c => c.ok && frozen.testMatrix.length && !frozen.testMatrix.some(r => matchesCriterion(c.name, r.acId)));
          if (unnamed.length) feedback.push('用例名缺少对应验收编号：' + unnamed.map(c => c.name).join('、'));
        }
        const [acceptance] = this.state.testSuites;
        const missingStatuses = missingAccessChecks(this.specText, acceptance.httpCoverage);
        if (missingStatuses.length) feedback.push('未观察到规格要求的真实权限拒绝 HTTP 状态：' + missingStatuses.join('、'));
        const uncovered = acceptance.httpCoverage.filter(r => !r.successful);
        if (uncovered.length) {
          feedback.push('集成测试缺少真实 HTTP 成功响应，请通过 src/server.mjs 的 createServer 启动临时服务，使用有效身份和数据完成并断言：' +
            uncovered.map(r => `${r.method} ${r.path}（${r.statuses.join('/') || '未请求'}）`).join('、'));
        }
        const missing = bindEvidenceToTestMatrix(frozen.testMatrix, [acceptance], null, acceptance.suiteName)
          .filter(r => r.status !== 'passed');
        if (missing.length) feedback.push('独立集成测试未通过或缺少：' + missing.map(r => r.acId).join('、'));
        // Diagnostic suites can read evidence from a previous attempt. They
        // must not turn a failed browser or service check into a green matrix.
        if (!diagnosticOnly) this.state.testMatrix = bindEvidenceToTestMatrix(frozen.testMatrix, this.state.testSuites, null, acceptance.suiteName);
      }

      if (!feedback.length) {
        const evidence = this.state.testSuites.map(s => s.evidencePath).concat(this.state.visualResult?.screenshots ?? []);
        for (const d of this.defectLedger.openDefects()) {
          this.defectLedger.closeDefect(d.defect_id, { verificationEvidence: evidence, verifiedBy: 'test', testPassed: true });
        }
        for (const rec of Object.values(this.state.taskRecords)) rec.verified = true;
        return { entryServerFile, healthPath, testFiles };
      }

      defects = this.defectLedger.recordDefects(feedback.map(description => ({
        description, target_task: 'INTEGRATION-FIX', files: testFiles,
        requirement_ids: frozen.testMatrix.filter(r => matchesCriterion(description, r.acId)).map(r => r.acId),
        defect_type: description.startsWith('双视口') ? 'visual_defect' : 'code_defect',
      })));
      const decision = this.reworkEngine.decideNextAction({
        taskId: 'INTEGRATION-FIX', stage: 'real_testing_integration', error: new Error(feedback.join('\n')),
        failedCases: this.state.testSuites.flatMap(s => s.cases.filter(c => !c.ok).map(c => c.name)),
      });
      tier = decision.tier;
      this.log('real_testing_integration', decision.role, `${decision.tierLabel}：${feedback.join('；').slice(0, 500)}`);
      if (decision.action === 'circuit_break') throw new Error(`集成失败：${feedback.join('；').slice(0, 1000)}`);
    }
  }

  async #deployVerifyAndDeliver({ entryServerFile, healthPath = '/', testFiles }) {
    let visualResult = { status: 'not_executed', viewports: [], screenshots: [] };
    const target = parseLoadTarget(this.specText);
    const apis = this.state.frozenContract.apis;
    this.state.loadResult = null;
    const requirements = browserRequirements(this.specText, apis);
    if (!this.enableVisualCheck && (requirements.flow || requirements.inject)) {
      throw new Error('规格要求浏览器实测，不能跳过页面流程或遮挡验证');
    }
    if (entryServerFile && this.enableVisualCheck) {
      const srv = await this.executor.startServer({ name:'live-acceptance', entryFile:entryServerFile, healthPath });
      try {
        visualResult = await verifyGeneratedUI({ executor:this.executor, url:srv.url,
          spec:this.specText, apis, evidenceDir:this.evidenceDir });
        if (hasReturnBaseline(this.specText)) {
          const comparison = await this.#checkBaseline('fixed-delivery', srv.url);
          if (comparison.error) throw new Error(comparison.error);
          visualResult.screenshots.push(...comparison.screenshots);
        }
        this.log('deploy_deliver', 'delivery', '无头浏览器双视口审查结果：' + visualResult.status);
      } finally {
        await this.executor.stopServer('live-acceptance');
      }
    }
    this.state.visualResult = visualResult;
    this.state.testMatrix = bindEvidenceToTestMatrix(this.state.frozenContract.testMatrix, this.state.testSuites,
      visualResult, this.state.testSuites[0]?.suiteName);

    const allTestsPassed = this.state.testSuites.length > 0 && this.state.testSuites.every(s => s.status === 'passed');
    const allAcPassed = this.state.testMatrix.length === 0 || this.state.testMatrix.every(r => r.status === 'passed');
    const allDefectsClosed = this.defectLedger.summary().allClosed;
    const visualOk = !this.enableVisualCheck || visualResult.status === 'passed';

    const prePackOk = allTestsPassed && allAcPassed && allDefectsClosed && visualOk;
    if (!prePackOk) throw new Error(`发布门禁未通过 ${visualResult.reason || ''}（tests=${allTestsPassed}, ac=${allAcPassed}, defectsClosed=${allDefectsClosed}, visual=${visualResult.status}）`);

    if (target) {
      const srv = await this.executor.startServer({ name:'load', entryFile:entryServerFile, healthPath });
      try {
        this.log('deploy_deliver', 'test', '开始本地压测：' + target.clients + ' 并发，持续 ' + target.durationMs / 60000 + ' 分钟');
        this.state.loadResult = await runMeasuredLoad({
          executor:this.executor, url:srv.url, spec:this.specText, apis, signal:this.abortController.signal,
          progress: row => this.log('deploy_deliver', 'test', '已测 ' + row.total + ' 次，本段 P95 ' + row.p95Ms + ' ms'),
        });
      } finally {
        await this.executor.stopServer('load');
      }
      const report = this.state.loadResult;
      this.log('deploy_deliver', 'test', '压测 ' + report.requests + ' 次，P95 ' + report.observedP95Ms + ' ms');
      if (!report.passed) throw new Error('压测 P95 超过规格上限');
      await verifyLoadEvidence(this.executor, target, report);
    }

    await generateDeliveryDocs(this.executor, {
      frozenContract: this.state.frozenContract,
      testMatrix: this.state.testMatrix,
      testSuites: this.state.testSuites,
      visualResult,
      loadResult: this.state.loadResult,
      defectLedger: this.defectLedger,
      reworkEvents: this.reworkEngine.events,
      budgetSnapshot: this.budgetStore.snapshot(),
      entryServerFile,
      succeeded: true,
    });

    await this.#checkPauseOrAbort();
    const cleanVerify = await packageAndVerifyCleanDelivery({
      executor: this.executor,
      archivePath: this.archivePath,
      loadEvidence: target ? { target, report:this.state.loadResult } : null,
      entryServerFile,
      healthPath,
      testFiles,
      expectedCases: this.state.testSuites.flatMap(s => s.cases.map(c => c.name)),
    });
    this.state.deliveryVerification = cleanVerify;
    if (cleanVerify.passed) this.state.archivePath = this.archivePath;
    this.log('deploy_deliver', 'delivery', `干净环境解包冷启复验：${cleanVerify.passed ? '通过' : '失败（' + cleanVerify.errors.join('；') + '）'}`);

    // Use the common failure path to replace the provisional report, too.
    if (!cleanVerify.passed) throw new Error(`干净环境交付复验失败：${cleanVerify.errors.join('；')}`);
  }

  getSnapshot() {
    const totalTests = this.state.testSuites.reduce((s, r) => s + (r.total || 0), 0);
    const passedTests = this.state.testSuites.reduce((s, r) => s + (r.passed || 0), 0);
    return {
      ...structuredClone(this.state),
      defects: this.defectLedger.snapshot(),
      defectSummary: this.defectLedger.summary(),
      rework: this.reworkEngine.snapshot(),
      budget: this.budgetStore.snapshot(),
      metrics: {
        totalTests,
        passedTests,
        passRate: totalTests ? Number(((passedTests / totalTests) * 100).toFixed(1)) : 0,
        acTotal: this.state.testMatrix.length,
        acPassed: this.state.testMatrix.filter(r => r.status === 'passed').length,
      },
    };
  }
}
