import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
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
import { bindEvidenceToTestMatrix, runBrowserVisualSuite, runNodeTestSuite } from '../runtime/verification-runner.mjs';
import { generateDeliveryDocs, packageAndVerifyCleanDelivery } from './delivery-agent.mjs';

export const PIPELINE_STAGES = Object.freeze([
  { id: 'contract_freeze', label: '1. 规格解析与契约冻结', role: 'architect' },
  { id: 'wbs_routing', label: '2. WBS 依赖图与动态调度', role: 'router' },
  { id: 'coding_selfcheck', label: '3. 真实编码写入与自检', role: 'worker' },
  { id: 'review_rework', label: '4. 独立评审与分级返工', role: 'review' },
  { id: 'real_testing_integration', label: '5. 真实测试与模块集成', role: 'test' },
  { id: 'deploy_deliver', label: '6. 部署验收与干净打包交付', role: 'delivery' },
]);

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
  const fileRe = /<<<FILE\s+path=["']([^"'\r\n]+)["']\s*>>>\r?\n?([\s\S]*?)<<<END_FILE>>>/g;
  for (const m of text.matchAll(fileRe)) {
    const path = m[1].trim();
    const content = m[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '') + '\n';
    if (path && content.trim()) files.push({ path, content });
  }
  if (files.length) {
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
  return parseJsonRobust(text);
}

/**
 * 默认 DeepSeek 调用适配层：
 * - 代码生成阶段使用零转义 <<<FILE>>> 文本协议（不强制 json_object），避免大段 HTML/JS 引号破坏 JSON
 * - 评审等纯结构化阶段使用 json_object
 */
export function createDeepSeekAdapter({ apiKey, model = 'deepseek-flash', endpoint = 'https://api.deepseek.com/chat/completions', fetchImpl = globalThis.fetch }) {
  return async function callModel({ systemPrompt, userPrompt, maxTokens = 12000, expectCodeBlocks = false, signal }) {
    if (!apiKey) {
      throw Object.assign(new Error('未配置 DEEPSEEK_API_KEY，无法调用实时模型生成代码。'), { status: 401 });
    }
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      const payload = {
        model,
        messages,
        stream: false,
        max_tokens: maxTokens,
        thinking: { type: 'disabled' },
        ...(expectCodeBlocks ? {} : { response_format: { type: 'json_object' } }),
      };
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`DeepSeek API 请求失败（HTTP ${res.status}）`), { providerStatus: res.status });
      }
      const body = await res.json();
      const choice = body?.choices?.[0];
      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        lastErr = new Error('模型返回空响应');
      } else {
        try {
          const parsed = expectCodeBlocks ? parseCodeBlocksOrJson(content) : parseJsonRobust(content);
          return {
            data: parsed,
            usage: body?.usage ?? null,
            model: body?.model || model,
          };
        } catch (err) {
          lastErr = err;
        }
      }
      if (attempt === 0) {
        messages.push({
          role: 'user',
          content: expectCodeBlocks
            ? `上一轮输出未能解析出文件块（${lastErr.message}）。请严格按 <<<SUMMARY>>>...<<<END_SUMMARY>>> 与 <<<FILE path="相对路径">>>...<<<END_FILE>>> 格式输出完整代码，不要省略闭合标签。`
            : `上一轮输出解析失败（${lastErr.message}）。请精简注释，严格输出完整合法的单个 JSON 对象，不要包含 Markdown 代码块。`,
        });
      }
    }
    throw lastErr;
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
    this.budgetStore = new PersistentBudgetStore({ runDir: this.runDir, runId, model, limits });
    this.executor = new IsolatedWorkspaceExecutor({ rootDir: this.workspaceDir });
    this.defectLedger = new DefectLedger();
    this.reworkEngine = new ReworkEngine({
      maxTier1Attempts: 2,
      maxTotalReworks: 6,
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

  async #invokeModelWithBudget({ taskId, role, systemPrompt, userPrompt, maxTokens = 12000, expectCodeBlocks = false }) {
    await this.#checkPauseOrAbort();
    const callId = `${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const reservation = await this.budgetStore.reserveCall({
      callId,
      taskId,
      estimatedInputBytes: Buffer.byteLength(systemPrompt + userPrompt, 'utf8'),
      maxTokens,
    });
    if (reservation.rolledOver) {
      this.log(this.state.currentStage, 'chief', `单轮请求限额已满，已在全局预算内自动续跑至第 ${reservation.roundNumber} 轮（累计调用 ${this.budgetStore.totalUsage.calls} 次，费用 ¥${this.budgetStore.snapshot().totalCostYuan}）`);
    }
    try {
      const reply = await withTransientRetry(
        () => this.llm({
          taskId,
          role,
          systemPrompt,
          userPrompt,
          maxTokens,
          expectCodeBlocks,
          signal: this.abortController.signal,
        }),
        {
          maxRetries: 2,
          baseDelayMs: 600,
          onRetry: info => this.log(this.state.currentStage, 'router', `任务 ${taskId} 临时调用失败，第 ${info.attempt} 次退避重试（${info.delayMs}ms）：${info.error}`),
        },
      );
      await reservation.settle(reply.usage, { rejected: false });
      return reply;
    } catch (error) {
      const rejected = [400, 401, 402, 403, 404, 422, 429].includes(error?.providerStatus ?? error?.status);
      await reservation.settle(null, { rejected });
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

  /**
   * 启动并自主推进 6 阶段全流程，直至 delivered 或给出可追溯的诚实终态（failed / aborted）。
   */
  async run() {
    this.state.status = 'running';
    this.state.startedAt = new Date().toISOString();
    await this.budgetStore.init();
    await this.executor.init({ clean: true });
    await mkdir(this.evidenceDir, { recursive: true });
    this.emit('state');

    let entryServerFile = null;
    let testFiles = [];

    try {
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
        systemPrompt: '你是 Architect Agent。根据解析后的设计规格，生成共享公共契约文件（数据常量、错误码、状态机、公共校验与严格 UTC 毫秒时间解析器）。请严格使用如下文件块格式输出（不要使用 JSON 包裹代码）：\n<<<SUMMARY>>>\n简短摘要\n<<<END_SUMMARY>>>\n<<<FILE path="src/contracts/shared.mjs">>>\n完整源码\n<<<END_FILE>>>',
        userPrompt: JSON.stringify({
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
      for (const f of contractFiles) {
        await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: 'WAVE0-CONTRACT' });
      }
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

      // ========== Stage 4: 独立评审与四级分级返工 ==========
      this.#startStage('review_rework');
      for (const task of tasks) {
        await this.#checkPauseOrAbort();
        await this.#reviewAndReworkTask(task.id);
      }
      await this.#finishStage('review_rework');

      // ========== Stage 5: 模块集成、真实测试执行与缺陷闭环 ==========
      this.#startStage('real_testing_integration');
      const integrationResult = await this.#integrateAndTestLoop();
      entryServerFile = integrationResult.entryServerFile;
      testFiles = integrationResult.testFiles;
      await this.#finishStage('real_testing_integration');

      // ========== Stage 6: 本地部署、视觉验收、脱敏打包与干净环境冷启复验 ==========
      this.#startStage('deploy_deliver');
      const deliveryOk = await this.#deployVerifyAndDeliver({ entryServerFile, testFiles });
      if (deliveryOk) {
        await this.#finishStage('deploy_deliver');
        this.state.status = 'delivered';
        this.state.stopReason = '全部阶段与真实验收通过，交付包已通过干净环境冷启验证。';
      } else {
        this.state.stages.deploy_deliver.status = 'failed';
        this.state.status = 'failed';
      }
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
      await this.budgetStore.saveCheckpoint(this.getSnapshot()).catch(() => {});
      this.emit('state');
      return this.getSnapshot();
    }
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
    });

    let files = [];
    let reply = null;
    let extraGuardNote = '';
    for (let guardTry = 0; guardTry < 3; guardTry++) {
      reply = await this.#invokeModelWithBudget({
        taskId,
        role,
        expectCodeBlocks: true,
        systemPrompt: `你是 ${AGENT_ROLES[role]?.name || 'Worker Agent'}。严格依据冻结契约与验收标准编写可运行的真实项目文件及自检测试。禁止占位代码，禁止修改无关模块，禁止删除或减少已有测试用例。请严格使用如下零转义文件块格式输出（每个文件一个 <<<FILE>>> 块，禁止用 JSON 包裹 HTML/CSS/JS 代码）：\n<<<SUMMARY>>>\n工作摘要\n<<<END_SUMMARY>>>\n<<<FILE path="src/...">>>\n完整文件内容\n<<<END_FILE>>>`,
        userPrompt: JSON.stringify({
          ...assembled.context,
          reworkInstruction: [reworkInstruction, extraGuardNote].filter(Boolean).join('\n') || undefined,
        }),
      });
      files = Array.isArray(reply.data?.files) ? reply.data.files : [];
      if (!files.length) {
        extraGuardNote = '上一轮未输出任何 <<<FILE>>> 文件块，请输出完整修改文件。';
        continue;
      }
      try {
        for (const f of files) {
          if (/\.(?:test|spec|case)\.[cm]?js$/i.test(f.path)) {
            const before = existingFiles.find(x => x.path === f.path)?.content;
            guardNoTestWeakening(before, f.content, f.path);
          }
        }
        extraGuardNote = '';
        break;
      } catch (guardErr) {
        this.log('coding_selfcheck', 'review', `任务 ${taskId} 触发防删测守卫，自动要求补回用例并重试（${guardTry + 1}/3）：${guardErr.message}`);
        extraGuardNote = `上一轮提交被防删测守卫拦截：${guardErr.message}。必须完整保留原有全部测试用例（数量不得减少，禁止 skip/only），只修正业务实现或缺陷断言！`;
        if (guardTry === 2) throw guardErr;
      }
    }
    if (!files.length) throw new Error(`任务 ${taskId} 未生成任何代码文件`);

    const written = [];
    for (const f of files) {
      await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: taskId });
      written.push({ path: f.path, content: f.content });
    }

    rec.files = [...new Set([...rec.files, ...written.map(f => f.path)])];
    const discoveredTests = rec.files.filter(p => /\.(?:test|spec|case)\.[cm]?js$/i.test(p));
    rec.testFiles = [...new Set([...(rec.testFiles ?? []), ...(reply.data?.testFiles ?? []), ...discoveredTests])];
    rec.upstreamDigests = upstreamDigests;
    rec.contractDigest = this.state.frozenContract.digest;

    // 开发自检：若任务生成了测试文件，立即在隔离工作区真实运行 node --test，确保实现与自检测试一致
    let selfTestResult = null;
    if (rec.testFiles.length) {
      selfTestResult = await runNodeTestSuite(this.executor, rec.testFiles, {
        evidenceDir: this.evidenceDir,
        suiteName: `${taskId.toLowerCase()}-selfcheck-${rec.attempts}`,
      });
      rec.selfTest = {
        status: selfTestResult.status,
        passed: selfTestResult.passed,
        failed: selfTestResult.failed,
        total: selfTestResult.total,
        exitCode: selfTestResult.exitCode,
        stderr: (selfTestResult.stderr || '').slice(0, 600),
      };
      this.log('coding_selfcheck', role, `任务 ${taskId} 自检测试：${selfTestResult.passed}/${selfTestResult.total} 通过（exit=${selfTestResult.exitCode}）`);
    }

    rec.handoff = buildStructuredHandoff({
      taskId,
      role,
      files: written,
      summary: reply.data?.summary || `${task.title} 已写入 ${written.length} 个文件`,
      testResult: selfTestResult,
      contractDigest: this.state.frozenContract.digest,
    });
    rec.status = 'done';
    this.log('coding_selfcheck', role, `任务 ${taskId} 已写入 ${written.length} 个文件：${written.map(f => f.path).join('、')}`);
    this.emit('task', { taskId, status: 'done' });
  }

  async #reviewAndReworkTask(taskId) {
    const task = this.state.tasks.find(t => t.id === taskId);
    const rec = this.state.taskRecords[taskId];

    for (let round = 0; round < 4; round++) {
      await this.#checkPauseOrAbort();
      const files = [];
      for (const p of rec.files) {
        files.push({ path: p, content: await this.executor.readFileSafe(p) });
      }
      const candidateHash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16);

      const reviewReply = await this.#invokeModelWithBudget({
        taskId: `${taskId}-REVIEW`,
        role: 'review',
        systemPrompt: '你是独立 Review Agent。逐项对照冻结契约、验收标准、自检测试结果与真实文件内容。\n规则：\n1. 仅对真正违反冻结契约、遗漏 AC 或导致自检测试失败的阻塞性问题标注 severity:"blocker" 并要求修改（changes_requested）。\n2. 风格建议、未在规格中要求的额外字段或命名偏好标注 severity:"minor"，不得阻断通过（若无 blocker，必须判 verdict:"pass"）。\n3. 严禁虚构规格未要求的新约束。\n严格返回 JSON：{"verdict":"pass|changes_requested","summary":"...","defects":[{"severity":"blocker|minor","description":"...","requirement_ids":["AC-01"],"defect_type":"code_defect|test_defect|contract_conflict|spec_ambiguity","files":["..."],"fix_suggestion":"..."}]}',
        userPrompt: JSON.stringify({
          frozenContract: {
            version: this.state.frozenContract.version,
            digest: this.state.frozenContract.digest,
            technicalDecisions: this.state.frozenContract.technicalDecisions,
          },
          task,
          selfTest: rec.selfTest ?? null,
          files,
        }),
      });

      const verdict = reviewReply.data?.verdict;
      const allDefects = Array.isArray(reviewReply.data?.defects) ? reviewReply.data.defects : [];
      const blockingDefects = allDefects.filter(d => d?.severity !== 'minor');
      const selfTestFailed = rec.selfTest && rec.selfTest.status === 'failed';

      if ((verdict === 'pass' || blockingDefects.length === 0) && !selfTestFailed) {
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

      // 登记拆分后的阻塞缺陷（若自检失败也一并登记）
      const defectsToRecord = [
        ...blockingDefects,
        ...(selfTestFailed ? [{
          description: `自检测试未通过（passed=${rec.selfTest.passed}/${rec.selfTest.total}, exit=${rec.selfTest.exitCode}）：${rec.selfTest.stderr}`,
          requirement_ids: task.acceptanceIds ?? [],
          defect_type: 'code_defect',
          files: rec.testFiles,
          fix_suggestion: '确保业务实现与自检测试的导出名称、参数顺序及断言完全对齐并通过 node --test',
        }] : []),
      ];
      const recorded = this.defectLedger.recordDefects(
        (defectsToRecord.length ? defectsToRecord : [{ description: reviewReply.data?.summary || '评审未通过', files: rec.files }])
          .map(d => ({ ...d, target_task: taskId })),
      );

      const decision = this.reworkEngine.decideNextAction({
        taskId,
        stage: 'review_rework',
        error: new Error(recorded.map(d => d.description).join('；')),
        failedCases: recorded.map(d => d.defect_id),
        candidateContentHash: candidateHash,
      });

      this.log('review_rework', decision.role, `${decision.tierLabel}：${decision.reason}`);
      if (decision.action === 'circuit_break' || decision.action === 'halt_fatal') {
        // 若自检测试已经通过且仅剩 spec_ambiguity 争议，由 Chief 裁决放行进入 Stage 5 真实端到端测试检验
        const onlySpecDispute = !selfTestFailed && recorded.every(d => d.defect_type === 'spec_ambiguity');
        if (onlySpecDispute) {
          this.log('review_rework', 'chief', `任务 ${taskId} 自检已通过且仅余非阻塞规格解读分歧，Chief 裁决转入 Stage 5 真实集成测试终验。`);
          return;
        }
        throw new Error(decision.reason);
      }

      for (const d of recorded) {
        this.defectLedger.markInRework(d.defect_id, {
          owner_agent: decision.role,
          escalation_tier: decision.tier,
          note: decision.reason,
        });
      }

      const reworkPrompt = [
        `[${decision.tierLabel}] 请逐条修复以下阻塞缺陷（若调整了导出函数名或签名，必须同步更新对应的 *.test.mjs 文件并确保全部自检用例通过）：`,
        ...recorded.map(d => `- ${d.defect_id} (${d.defect_type}): ${d.description} | 建议：${d.fix_suggestion || '按冻结契约修正'}`),
        decision.tier >= 2 ? '请先分析根因，不要重复上一版相同改法，确保实现、注释、正则与自检测试完全一致。' : '',
      ].filter(Boolean).join('\n');

      const execRole = decision.tier === 1 ? 'worker' : decision.tier === 2 ? 'lead_dev' : 'chief';
      await this.#executeCodingTask(taskId, { reworkInstruction: reworkPrompt, role: execRole, tier: decision.tier });
      for (const d of recorded) {
        this.defectLedger.markFixedPendingVerify(d.defect_id, { files: rec.files, fixSummary: `${execRole} 已提交修复` });
      }
    }
    // 若最后一次自检测试已全部通过，允许进入 Stage 5 由真实集成测试做最终裁判，避免静态评审空耗
    if (rec.selfTest?.status === 'passed') {
      this.log('review_rework', 'chief', `任务 ${taskId} 已达评审上限但自检测试全部通过（${rec.selfTest.passed}/${rec.selfTest.total}），由 Chief 移交 Stage 5 真实集成测试裁决。`);
      return;
    }
    throw new Error(`任务 ${taskId} 评审返工轮次耗尽仍未通过`);
  }

  async #integrateAndTestLoop() {
    // 1. Integration Agent 生成/补齐项目入口 package.json、HTTP 服务入口与完整测试套件
    const allFiles = await this.executor.listFiles();
    const integrationReply = await this.#invokeModelWithBudget({
      taskId: 'INTEGRATION-ASSEMBLE',
      role: 'integration',
      expectCodeBlocks: true,
      systemPrompt: '你是 Integration Agent & Test Agent。检查当前工作区全部文件，补齐可运行的 package.json、服务器入口（监听 process.env.PORT || 3000，提供健康检查与前后端路由）以及覆盖全部验收标准 AC-xx 的真实 node:test 自动化测试脚本（用例名称必须包含对应 AC 编号）。请严格使用如下格式输出：\n<<<SUMMARY>>>\n集成摘要\n<<<END_SUMMARY>>>\n<<<META>>>\n{"entryServerFile":"src/server.mjs","healthPath":"/health","testFiles":["tests/..."]}\n<<<END_META>>>\n<<<FILE path="package.json">>>\n...\n<<<END_FILE>>>',
      userPrompt: JSON.stringify({
        frozenContract: {
          project: this.state.frozenContract.project,
          apis: this.state.frozenContract.apis,
          acceptanceCriteria: this.state.frozenContract.acceptanceCriteria,
          testMatrix: this.state.frozenContract.testMatrix,
        },
        workspaceFiles: allFiles,
        handoffs: Object.values(this.state.taskRecords).map(r => r.handoff).filter(Boolean),
      }),
    });

    const entryServerFile = integrationReply.data?.entryServerFile || null;
    const healthPath = integrationReply.data?.healthPath || '/';
    let testFiles = Array.isArray(integrationReply.data?.testFiles) ? integrationReply.data.testFiles : [];

    for (const f of integrationReply.data?.files ?? []) {
      await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: 'INTEGRATION-ASSEMBLE' });
    }
    if (!testFiles.length) {
      testFiles = (await this.executor.listFiles()).filter(p => /\.(?:test|spec|case)\.[cm]?js$/i.test(p));
    }

    // 2. 真实运行测试；失败则拆单 -> 四级返工 -> 复测直到全部通过或触发熔断
    for (let attempt = 1; attempt <= 5; attempt++) {
      await this.#checkPauseOrAbort();
      const suiteRes = await runNodeTestSuite(this.executor, testFiles, {
        evidenceDir: this.evidenceDir,
        suiteName: `integration-run-${attempt}`,
      });
      this.state.testSuites = [suiteRes];
      this.state.testMatrix = bindEvidenceToTestMatrix(this.state.frozenContract.testMatrix, this.state.testSuites, this.state.visualResult);
      this.log('real_testing_integration', 'test', `真实测试第 ${attempt} 轮：${suiteRes.passed}/${suiteRes.total} 通过，失败 ${suiteRes.failed}，exitCode=${suiteRes.exitCode}`);
      this.emit('state');

      if (suiteRes.status === 'passed') {
        for (const d of this.defectLedger.openDefects()) {
          this.defectLedger.closeDefect(d.defect_id, {
            verificationEvidence: `${suiteRes.evidencePath}（${suiteRes.passed}/${suiteRes.total} passed）`,
            verifiedBy: 'test',
            testPassed: true,
          });
        }
        for (const rec of Object.values(this.state.taskRecords)) rec.verified = true;
        return { entryServerFile, healthPath, testFiles };
      }

      // 将失败用例拆分为逐条缺陷并触发分级返工
      const failedCases = suiteRes.cases.filter(c => !c.ok);
      const defects = this.defectLedger.recordDefects(
        (failedCases.length ? failedCases : [{ name: `测试套件退出码 ${suiteRes.exitCode}` }]).map(fc => {
          const acMatch = fc.name.match(/AC-0*[1-9]\d*/i);
          const acId = acMatch ? 'AC-' + acMatch[0].slice(3).padStart(2, '0').toUpperCase() : null;
          return {
            description: `真实测试失败：${fc.name}`,
            requirement_ids: acId ? [acId] : [],
            defect_type: 'code_defect',
            target_task: 'INTEGRATION-FIX',
            files: testFiles,
            evidence: [suiteRes.evidencePath || suiteRes.stderr.slice(0, 300)],
          };
        }),
      );

      const decision = this.reworkEngine.decideNextAction({
        taskId: 'INTEGRATION-FIX',
        stage: 'real_testing_integration',
        error: new Error(defects.map(d => d.description).join('；')),
        stderr: suiteRes.stderr,
        failedCases: failedCases.map(c => c.name),
      });
      this.log('real_testing_integration', decision.role, `${decision.tierLabel}：${decision.reason}`);
      if (decision.action === 'circuit_break' || decision.action === 'halt_fatal') {
        throw new Error(decision.reason);
      }

      const fixReply = await this.#invokeModelWithBudget({
        taskId: `INTEGRATION-FIX-${attempt}`,
        role: decision.role === 'worker' ? 'lead_dev' : decision.role,
        expectCodeBlocks: true,
        systemPrompt: '你是故障修复 Agent。根据真实测试 stdout/stderr 报错与冻结契约，定向修复业务代码缺陷。禁止删除或弱化测试断言。请严格使用 <<<SUMMARY>>>...<<<END_SUMMARY>>> 与 <<<FILE path="...">>>...<<<END_FILE>>> 格式输出修改后的完整文件。',
        userPrompt: JSON.stringify({
          tier: decision.tier,
          defects,
          stdout: suiteRes.stdout.slice(-3000),
          stderr: suiteRes.stderr.slice(-2000),
          workspaceFiles: await this.executor.listFiles(),
        }),
      });
      let guardRejected = false;
      for (const f of fixReply.data?.files ?? []) {
        if (/\.(?:test|spec|case)\.[cm]?js$/i.test(f.path)) {
          let before = '';
          try { before = await this.executor.readFileSafe(f.path); } catch {}
          try {
            guardNoTestWeakening(before, f.content, f.path);
          } catch (guardErr) {
            this.log('real_testing_integration', 'review', `修复被防删测守卫拦截，保留原测试文件并在下轮重试：${guardErr.message}`);
            guardRejected = true;
            continue;
          }
        }
        await this.executor.writeFileSafe(f.path, f.content, { ownerTaskId: 'INTEGRATION-FIX' });
      }
      if (guardRejected) continue;
      for (const d of defects) {
        this.defectLedger.markFixedPendingVerify(d.defect_id, { fixSummary: fixReply.data?.summary || '已修复待复测' });
      }
    }
    throw new Error('真实测试多轮返工后仍未全部通过');
  }

  async #deployVerifyAndDeliver({ entryServerFile, healthPath = '/', testFiles }) {
    let visualResult = { status: 'not_executed', viewports: [], screenshots: [] };
    if (entryServerFile) {
      const srv = await this.executor.startServer({
        name: 'live-acceptance',
        entryFile: entryServerFile,
        healthPath,
        timeoutMs: 15000,
      });
      this.log('deploy_deliver', 'delivery', `本地服务已启动：${srv.url}（健康检查 HTTP ${srv.healthStatus}）`);
      try {
        if (this.enableVisualCheck) {
          visualResult = await runBrowserVisualSuite({
            url: srv.url,
            evidenceDir: this.evidenceDir,
          });
          this.log('deploy_deliver', 'delivery', `无头浏览器双视口审查结果：${visualResult.status}`);
        }
      } finally {
        await this.executor.stopServer('live-acceptance');
      }
    }
    this.state.visualResult = visualResult;
    this.state.testMatrix = bindEvidenceToTestMatrix(this.state.frozenContract.testMatrix, this.state.testSuites, visualResult);

    const allTestsPassed = this.state.testSuites.length > 0 && this.state.testSuites.every(s => s.status === 'passed');
    const allAcPassed = this.state.testMatrix.length === 0 || this.state.testMatrix.every(r => r.status === 'passed');
    const allDefectsClosed = this.defectLedger.summary().allClosed;
    const visualOk = !this.enableVisualCheck || visualResult.status === 'passed' || visualResult.status === 'not_executed';

    const prePackOk = allTestsPassed && allAcPassed && allDefectsClosed && visualOk;

    await generateDeliveryDocs(this.executor, {
      frozenContract: this.state.frozenContract,
      testMatrix: this.state.testMatrix,
      testSuites: this.state.testSuites,
      visualResult,
      defectLedger: this.defectLedger,
      reworkEvents: this.reworkEngine.events,
      budgetSnapshot: this.budgetStore.snapshot(),
      entryServerFile,
      succeeded: prePackOk,
      failureContext: prePackOk ? null : {
        lastSucceededStage: this.state.lastSucceededStage,
        reason: `发布门禁未通过（tests=${allTestsPassed}, ac=${allAcPassed}, defectsClosed=${allDefectsClosed}, visual=${visualResult.status}）`,
        recoveryPoint: 'deploy_deliver',
      },
    });

    const cleanVerify = await packageAndVerifyCleanDelivery({
      executor: this.executor,
      archivePath: this.archivePath,
      entryServerFile,
      healthPath,
      testFiles,
    });
    this.state.deliveryVerification = cleanVerify;
    this.state.archivePath = this.archivePath;
    this.log('deploy_deliver', 'delivery', `干净环境解包冷启复验：${cleanVerify.passed ? '通过' : '失败（' + cleanVerify.errors.join('；') + '）'}`);

    const finalOk = prePackOk && cleanVerify.passed;
    if (!finalOk) {
      this.state.stopReason = cleanVerify.errors.length
        ? `干净环境交付复验失败：${cleanVerify.errors.join('；')}`
        : `验收门禁未全部通过（AC 通过 ${this.state.testMatrix.filter(r => r.status === 'passed').length}/${this.state.testMatrix.length}）`;
      this.state.recoveryPoint = 'deploy_deliver';
    }
    return finalOk;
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
