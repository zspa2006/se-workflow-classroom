import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { estimate } from '../../spending.mjs';

/**
 * 持久化运行存储、全局/单轮预算自动续跑与追加式用量账本。
 * - 区分 globalBudgetFen / globalMaxCalls 与 roundMaxCalls / roundBudgetFen
 * - 单轮用尽时在全局预算内自动开启下一轮继续执行，累计计费永不清零
 * - 支持总费用、总执行时间、最大无进展次数的熔断与断点恢复
 */
export class PersistentBudgetStore {
  constructor({ runDir, runId, model = 'deepseek-flash', limits = {} }) {
    this.runDir = runDir;
    this.runId = runId;
    this.model = model;
    this.statePath = join(runDir, 'run-state.json');
    this.journalPath = join(runDir, 'usage-journal.jsonl');

    this.limits = {
      globalBudgetFen: Number(limits.globalBudgetFen ?? 1500),       // 默认全局总预算 15.00 元（1500 分）
      globalMaxCalls: Number(limits.globalMaxCalls ?? 120),          // 默认全局最大调用 120 次
      roundBudgetFen: Number(limits.roundBudgetFen ?? 200),          // 默认单轮预算 2.00 元
      roundMaxCalls: Number(limits.roundMaxCalls ?? 12),             // 默认单轮请求上限 12 次
      maxDurationMs: Number(limits.maxDurationMs ?? 30 * 60 * 1000), // 默认最长 30 分钟
      maxNoProgress: Number(limits.maxNoProgress ?? 5),              // 默认全局无进展熔断阈值
    };

    this.startedAt = Date.now();
    this.roundNumber = 1;
    this.roundUsage = { calls: 0, micros: 0 };
    this.totalUsage = { calls: 0, input: 0, output: 0, cached: 0, micros: 0, unknown: 0 };
    this.roundRollovers = [];
    this.noProgressStreak = 0;
  }

  async init() {
    await mkdir(this.runDir, { recursive: true });
    await this.reconcileJournal();
  }

  /**
   * 崩溃恢复时对账追加式用量日志：保留所有已发生的费用与未确认 intent，累计计费永不清零。
   */
  async reconcileJournal() {
    if (!existsSync(this.journalPath)) return;
    const raw = await readFile(this.journalPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const intents = new Map();
    const rounds = new Map();
    const account = (entry, charge) => {
      const round = entry.roundNumber || 1;
      const usage = rounds.get(round) || { calls: 0, micros: 0 };
      usage.calls += 1;
      usage.micros += charge;
      rounds.set(round, usage);
      micros += charge;
    };
    let calls = 0, input = 0, output = 0, cached = 0, micros = 0, unknown = 0;
    let maxRound = 1;

    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.roundNumber > maxRound) maxRound = entry.roundNumber;
      if (entry.type === 'intent') {
        intents.set(entry.callId, entry);
      } else if (entry.type === 'receipt') {
        const intent = intents.get(entry.callId);
        intents.delete(entry.callId);
        calls += 1;
        input += entry.input || 0;
        output += entry.output || 0;
        cached += entry.cached || 0;
        // A failed transport can leave a receipt without usage. Keep the
        // original reservation across restarts, just as settle() did in memory.
        account(entry, entry.micros ?? intent?.reservedMicros ?? 0);
        if (entry.micros == null) unknown += 1;
      } else if (entry.type === 'round_rollover') {
        this.roundRollovers.push(entry);
      }
    }
    // 崩溃前发出但未收到回执的 intent 也计入保守预留，防止重启绕开预算
    for (const dangling of intents.values()) {
      calls += 1;
      account(dangling, dangling.reservedMicros || 0);
      unknown += 1;
    }
    this.roundNumber = maxRound;
    this.roundUsage = rounds.get(maxRound) || { calls: 0, micros: 0 };
    this.totalUsage = { calls, input, output, cached, micros, unknown };
  }

  /**
   * 检查全局熔断条件（总预算、总调用次数、总时长、无进展熔断）。
   */
  checkCircuitBreaker() {
    const elapsedMs = Date.now() - this.startedAt;
    if (elapsedMs > this.limits.maxDurationMs) {
      return { tripped: true, code: 'MAX_DURATION_EXCEEDED', message: `已超过总执行时间上限（${Math.round(this.limits.maxDurationMs / 1000)}s），触发熔断。` };
    }
    if (this.totalUsage.calls >= this.limits.globalMaxCalls) {
      return { tripped: true, code: 'GLOBAL_CALLS_EXCEEDED', message: `已达到全局模型调用次数上限（${this.limits.globalMaxCalls} 次），触发熔断。` };
    }
    if (this.totalUsage.micros >= this.limits.globalBudgetFen * 10000) {
      return { tripped: true, code: 'GLOBAL_BUDGET_EXCEEDED', message: `已达到全局总预算上限（¥${(this.limits.globalBudgetFen / 100).toFixed(2)}），触发熔断。` };
    }
    if (this.noProgressStreak >= this.limits.maxNoProgress) {
      return { tripped: true, code: 'NO_PROGRESS_CIRCUIT_BREAKER', message: `连续 ${this.noProgressStreak} 次无进展，触发熔断。` };
    }
    return { tripped: false };
  }

  /**
   * 为下一次模型调用预留额度。
   * 若单轮限额已满但全局总预算仍有余量，自动切入下一轮并记录续跑事件（永不清零累计费用）。
   */
  async reserveCall({ callId, taskId, estimatedInputBytes = 4096, maxTokens = 4096 }) {
    const breaker = this.checkCircuitBreaker();
    if (breaker.tripped) {
      throw Object.assign(new Error(breaker.message), { budgetStop: true, code: breaker.code });
    }

    const est = estimate(this.model, { prompt_tokens: estimatedInputBytes, completion_tokens: maxTokens });
    const reservedMicros = est?.micros ?? 50000;

    // 校验全局预算是否足以覆盖本次预留
    if (this.totalUsage.micros + reservedMicros > this.limits.globalBudgetFen * 10000) {
      throw Object.assign(
        new Error(`全局剩余预算不足以预留下一次请求（累计 ¥${(this.totalUsage.micros / 1e6).toFixed(4)} / 上限 ¥${(this.limits.globalBudgetFen / 100).toFixed(2)}）`),
        { budgetStop: true, code: 'GLOBAL_BUDGET_EXCEEDED' },
      );
    }

    // 单轮限额用尽时 -> 在全局预算内自动续跑下一轮！
    const roundCallsFull = this.roundUsage.calls >= this.limits.roundMaxCalls;
    const roundBudgetFull = this.roundUsage.micros + reservedMicros > this.limits.roundBudgetFen * 10000;
    let rolledOver = false;
    if (roundCallsFull || roundBudgetFull) {
      const rolloverEvent = {
        type: 'round_rollover',
        fromRound: this.roundNumber,
        toRound: this.roundNumber + 1,
        reason: roundCallsFull ? 'round_calls_exhausted' : 'round_budget_exhausted',
        cumulativeCalls: this.totalUsage.calls,
        cumulativeMicros: this.totalUsage.micros,
        at: new Date().toISOString(),
      };
      this.roundNumber += 1;
      this.roundUsage = { calls: 0, micros: 0 };
      this.roundRollovers.push(rolloverEvent);
      rolledOver = true;
    }

    this.roundUsage.calls += 1;
    this.roundUsage.micros += reservedMicros;
    this.totalUsage.calls += 1;
    this.totalUsage.micros += reservedMicros;

    const intent = {
      type: 'intent',
      callId,
      taskId,
      roundNumber: this.roundNumber,
      reservedMicros,
      at: new Date().toISOString(),
    };
    // Reserve synchronously before yielding to another worker. A late receipt
    // still belongs to its original round even if another call rolled over.
    const roundUsage = this.roundUsage;
    const entries = rolledOver ? [this.roundRollovers.at(-1), intent] : [intent];
    await appendFile(this.journalPath, entries.map(e => JSON.stringify(e) + '\n').join(''), 'utf8');

    return {
      roundNumber: intent.roundNumber,
      rolledOver,
      settle: async (usage, { rejected = false } = {}) => {
        const actual = estimate(this.model, usage);
        const charge = rejected ? 0 : (actual?.micros ?? reservedMicros);
        const delta = charge - reservedMicros;
        roundUsage.micros += delta;
        this.totalUsage.micros += delta;
        if (actual) {
          this.totalUsage.input += actual.input;
          this.totalUsage.output += actual.output;
          this.totalUsage.cached += actual.cached;
        } else if (!rejected) {
          this.totalUsage.unknown += 1;
        }
        const receipt = {
          type: 'receipt',
          callId,
          taskId,
          roundNumber: intent.roundNumber,
          rejected,
          input: actual?.input ?? 0,
          output: actual?.output ?? 0,
          cached: actual?.cached ?? 0,
          micros: rejected ? 0 : (actual?.micros ?? null),
          at: new Date().toISOString(),
        };
        await appendFile(this.journalPath, JSON.stringify(receipt) + '\n', 'utf8');
      },
    };
  }

  /**
   * 原子写入运行状态断点，支持任意时刻崩溃恢复。
   */
  async saveCheckpoint(state) {
    await mkdir(dirname(this.statePath), { recursive: true });
    const tmpPath = this.statePath + '.tmp';
    const payload = {
      ...state,
      budget: this.snapshot(),
      savedAt: new Date().toISOString(),
    };
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    await rename(tmpPath, this.statePath);
  }

  async loadCheckpoint() {
    if (!existsSync(this.statePath)) return null;
    const raw = await readFile(this.statePath, 'utf8');
    return JSON.parse(raw);
  }

  snapshot() {
    return {
      model: this.model,
      limits: { ...this.limits },
      roundNumber: this.roundNumber,
      roundUsage: { ...this.roundUsage },
      totalUsage: { ...this.totalUsage },
      totalCostYuan: Number((this.totalUsage.micros / 1e6).toFixed(4)),
      roundRollovers: [...this.roundRollovers],
      elapsedMs: Date.now() - this.startedAt,
      noProgressStreak: this.noProgressStreak,
    };
  }
}
