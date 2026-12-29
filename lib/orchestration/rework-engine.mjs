import { createHash } from 'node:crypto';

/**
 * 故障分类：严格区分模型调用/网络故障、调度故障与业务代码缺陷。
 */
export const FAILURE_KINDS = Object.freeze({
  MODEL_TRANSIENT: 'model_transient',     // 429 / 5xx / 网络超时 -> 有限退避重试
  MODEL_FATAL: 'model_fatal',             // 401 / 402 / 403 -> 停止新派发并明确报告
  SCHEDULER_FAULT: 'scheduler_fault',     // 写冲突 / 依赖锁 / 端口占用 -> 调度器局部串行或重分配端口
  CODE_DEFECT: 'code_defect',             // 编译/语法/单测/API/视觉失败 -> 四级分级返工
  TEST_DEFECT: 'test_defect',             // 测试脚本契约误用或断言错误 -> 独立评审复核后修订测试
  CONTRACT_CONFLICT: 'contract_conflict', // 公共契约冲突或版本漂移 -> Architect 冻结新版本
  SPEC_AMBIGUITY: 'spec_ambiguity',       // 规格不可消解矛盾 -> Chief 记录并生成诚实失败报告
});

export const REWORK_TIERS = Object.freeze({
  1: { tier: 1, role: 'worker', label: '一级返工（原开发 Agent 定向修复）' },
  2: { tier: 2, role: 'lead_dev', label: '二级返工（主 Dev 根因分析与方案调整）' },
  3: { tier: 3, role: 'review', label: '三级升级（独立评审裁决代码/测试/契约/需求）' },
  4: { tier: 4, role: 'chief', label: '四级升级（Chief 重新规划任务/依赖或更换执行 Agent）' },
});

/**
 * 归一化错误指纹：剥离时间戳、端口、临时路径等易变噪声，避免用同类报错重复发送相同提示词。
 */
export function computeErrorFingerprint({ taskId, stage = '', message = '', stderr = '', failedCases = [] }) {
  const clean = text => String(text || '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<TS>')
    .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<PORT>')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<PATH>')
    .replace(/\/tmp\/[^\s'"]+/g, '<PATH>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);

  return createHash('sha256')
    .update(JSON.stringify({
      taskId,
      stage,
      message: clean(message),
      stderr: clean(stderr),
      failedCases: [...(failedCases ?? [])].sort(),
    }))
    .digest('hex')
    .slice(0, 20);
}

/**
 * 将异常准确分类，以便执行不同的恢复策略。
 */
export function classifyFailure(error, context = {}) {
  const status = error?.providerStatus ?? error?.status;
  const msg = String(error?.message || error || '');

  if ([401, 402, 403].includes(status) || /余额不足|密钥无效/.test(msg)) {
    return { kind: FAILURE_KINDS.MODEL_FATAL, retryable: false, backoffMs: 0 };
  }
  if ([429, 500, 502, 503, 504].includes(status) || /超时|timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|^terminated$|UND_ERR_SOCKET|无法连接|频率上限|暂时不可用/i.test(msg)) {
    return { kind: FAILURE_KINDS.MODEL_TRANSIENT, retryable: true, backoffMs: 1500 };
  }
  if (/EADDRINUSE|写范围冲突|调度已失效|并发写入/i.test(msg)) {
    return { kind: FAILURE_KINDS.SCHEDULER_FAULT, retryable: true, backoffMs: 500 };
  }
  if (context.adjudication === 'test_defect') {
    return { kind: FAILURE_KINDS.TEST_DEFECT, retryable: true, backoffMs: 0 };
  }
  if (context.adjudication === 'contract_conflict') {
    return { kind: FAILURE_KINDS.CONTRACT_CONFLICT, retryable: true, backoffMs: 0 };
  }
  if (context.adjudication === 'spec_ambiguity') {
    return { kind: FAILURE_KINDS.SPEC_AMBIGUITY, retryable: false, backoffMs: 0 };
  }
  return { kind: FAILURE_KINDS.CODE_DEFECT, retryable: true, backoffMs: 0 };
}

/**
 * 四级返工与无进展守卫：
 * - 两轮一级修复失败后自动升级至二级（主 Dev）、三级（独立评审裁决）、四级（Chief 重规划）
 * - 用错误指纹与候选产物哈希阻止重复发送相同提示词
 */
export class ReworkEngine {
  constructor({ maxTier1Attempts = 2, maxTotalReworks = 6, maxNoProgress = 3 } = {}) {
    this.maxTier1Attempts = maxTier1Attempts;
    this.maxTotalReworks = maxTotalReworks;
    this.maxNoProgress = maxNoProgress;
    this.taskTrackers = new Map();
    this.events = [];
  }

  trackerFor(taskId) {
    if (!this.taskTrackers.has(taskId)) {
      this.taskTrackers.set(taskId, {
        taskId,
        tier: 1,
        tier1Attempts: 0,
        totalReworks: 0,
        noProgressCount: 0,
        fingerprints: [],
        candidateHashes: [],
        lastPromptStrategy: 'targeted_fix',
      });
    }
    return this.taskTrackers.get(taskId);
  }

  /**
   * 登记一次任务失败并决定下一步处理层级与策略。
   */
  decideNextAction({ taskId, stage, error, stderr = '', failedCases = [], candidateContentHash = null, matchedViews }) {
    const tracker = this.trackerFor(taskId);
    // 本地测试和评审文本中的“超时”属于交付缺陷，不能重置返工计数。
    const classification = ['review_rework', 'real_testing_integration', 'deploy_deliver'].includes(stage) && !error?.providerStatus
      ? { kind: FAILURE_KINDS.CODE_DEFECT } : classifyFailure(error);

    if (classification.kind === FAILURE_KINDS.MODEL_FATAL) {
      return this.#record(taskId, {
        action: 'halt_fatal',
        tier: 4,
        role: 'chief',
        failureKind: classification.kind,
        reason: `模型服务致命错误（不可自动重试）：${error?.message || error}`,
      });
    }

    if (classification.kind === FAILURE_KINDS.MODEL_TRANSIENT) {
      return this.#record(taskId, {
        action: 'backoff_retry',
        tier: tracker.tier,
        role: 'router',
        failureKind: classification.kind,
        backoffMs: classification.backoffMs * Math.min(4, tracker.totalReworks + 1),
        reason: `模型或网络临时故障，确认原调用状态后退避重试：${error?.message || error}`,
      });
    }

    if (classification.kind === FAILURE_KINDS.SCHEDULER_FAULT) {
      return this.#record(taskId, {
        action: 'reschedule_serial',
        tier: tracker.tier,
        role: 'router',
        failureKind: classification.kind,
        reason: `调度或资源冲突，转为串行或重新分配隔离资源：${error?.message || error}`,
      });
    }

    // 业务代码/评审/测试失败 -> 错误指纹 & 无进展检测
    const fp = computeErrorFingerprint({
      taskId,
      stage,
      message: error?.message || String(error || ''),
      stderr,
      failedCases,
    });
    const repeatedFpCount = tracker.fingerprints.filter(x => x === fp).length;
    const repeatedCandidate = Boolean(candidateContentHash && tracker.candidateHashes.includes(candidateContentHash));
    tracker.fingerprints.push(fp);
    if (candidateContentHash) tracker.candidateHashes.push(candidateContentHash);

    // A long failure report can have an identical prefix even when several
    // pages were fixed. Only a new high resets the no-progress counter.
    const improved = Number.isInteger(matchedViews) && matchedViews > (tracker.bestMatchedViews ?? 0);
    if (improved) {
      tracker.bestMatchedViews = matchedViews;
      this.recordProgress(taskId, '逐像素比对通过数提高到 ' + matchedViews);
    } else if (repeatedFpCount >= 1 || repeatedCandidate) {
      tracker.noProgressCount += 1;
    } else {
      tracker.noProgressCount = Math.max(0, tracker.noProgressCount - 1);
    }

    tracker.totalReworks += 1;

    // 超过总返工上限或无进展熔断 -> 交给 Chief 终态裁决
    if (tracker.totalReworks > this.maxTotalReworks || tracker.noProgressCount >= this.maxNoProgress) {
      tracker.tier = 4;
      return this.#record(taskId, {
        action: 'circuit_break',
        tier: 4,
        role: 'chief',
        fingerprint: fp,
        repeatedFpCount,
        noProgressCount: tracker.noProgressCount,
        failureKind: classification.kind,
        reason: `任务 ${taskId} 达到无进展熔断或最大返工次数（总返工 ${tracker.totalReworks}，无进展 ${tracker.noProgressCount}），停止重复尝试。`,
      });
    }

    // 分级升级逻辑：
    // - 一级最多两轮，且若首次即出现相同错误指纹则立即升级，禁止重复发相同提示词
    if (tracker.tier === 1 && tracker.tier1Attempts < this.maxTier1Attempts && repeatedFpCount === 0 && !repeatedCandidate) {
      tracker.tier1Attempts += 1;
      tracker.lastPromptStrategy = 'targeted_fix';
      return this.#record(taskId, {
        action: 'rework',
        tier: 1,
        role: 'worker',
        fingerprint: fp,
        promptStrategy: 'targeted_fix',
        reason: `一级返工（${tracker.tier1Attempts}/${this.maxTier1Attempts}）：交由原 Worker Agent 依据具体失败证据定向修复。`,
      });
    }

    if (tracker.tier <= 1) {
      tracker.tier = 2;
      tracker.lastPromptStrategy = 'root_cause_redesign';
      return this.#record(taskId, {
        action: 'escalate_rework',
        tier: 2,
        role: 'lead_dev',
        fingerprint: fp,
        promptStrategy: 'root_cause_redesign',
        reason: repeatedFpCount > 0
          ? `检测到重复错误指纹 ${fp}，跳过重复提示词并直接升级至二级（主 Dev 根因分析与方案调整）。`
          : `一级返修 ${this.maxTier1Attempts} 轮未解决，自动升级至二级（主 Dev 根因分析与修复方案调整）。`,
      });
    }

    if (tracker.tier === 2) {
      tracker.tier = 3;
      tracker.lastPromptStrategy = 'independent_adjudication';
      return this.#record(taskId, {
        action: 'escalate_adjudicate',
        tier: 3,
        role: 'review',
        fingerprint: fp,
        promptStrategy: 'independent_adjudication',
        reason: '二级返工后仍未通过，自动升级至三级（独立 Review Agent 裁决属于代码错误、测试错误、契约冲突还是需求歧义）。',
      });
    }

    // Tier 3 -> Tier 4 Chief Replan
    tracker.tier = 4;
    tracker.lastPromptStrategy = 'chief_replan';
    return this.#record(taskId, {
      action: 'escalate_replan',
      tier: 4,
      role: 'chief',
      fingerprint: fp,
      promptStrategy: 'chief_replan',
      reason: '三级裁决后仍受阻，自动升级至四级（Chief Agent 重新规划任务拆分、依赖关系或更换执行策略）。',
    });
  }

  /**
   * 任务取得真实进展（例如修复后通过了更多用例或最终通过）时重置无进展计数。
   */
  recordProgress(taskId, note = '') {
    const tracker = this.trackerFor(taskId);
    tracker.noProgressCount = 0;
    this.events.push({
      taskId,
      action: 'progress',
      tier: tracker.tier,
      note,
      at: new Date().toISOString(),
    });
  }

  #record(taskId, decision) {
    const event = {
      taskId,
      ...decision,
      tierLabel: REWORK_TIERS[decision.tier]?.label ?? `Tier ${decision.tier}`,
      at: new Date().toISOString(),
    };
    this.events.push(event);
    return event;
  }

  snapshot() {
    return {
      trackers: Object.fromEntries([...this.taskTrackers.entries()].map(([k, v]) => [k, structuredClone(v)])),
      events: structuredClone(this.events),
    };
  }
}

/**
 * 有限退避重试包装器：对临时 API 故障（429/5xx/超时）执行退避重试，防止无限重试。
 */
export async function withTransientRetry(fn, { maxRetries = 2, baseDelayMs = 800, onRetry } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (error) {
      const info = classifyFailure(error);
      if (!info.retryable || info.kind !== FAILURE_KINDS.MODEL_TRANSIENT || attempt >= maxRetries) {
        throw error;
      }
      attempt += 1;
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      onRetry?.({ attempt, delayMs, error: error?.message || String(error) });
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}
