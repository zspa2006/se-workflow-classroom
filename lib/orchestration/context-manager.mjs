import { createHash } from 'node:crypto';

/**
 * 零依赖中英文加权 Token 估算器（中文 0.85，ASCII 0.28，JSON 符号 0.45）。
 */
export function estimateTokens(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) tokens += 0.85;
    else if (code === 123 || code === 125 || code === 91 || code === 93 || code === 34 || code === 58) tokens += 0.45;
    else tokens += 0.28;
  }
  return Math.ceil(tokens);
}

/**
 * 压缩历史报告，只保留关键结论、失败项与证据路径，避免中大型项目上下文膨胀。
 */
export function compressReport(report, maxChars = 1200) {
  const text = typeof report === 'string' ? report : JSON.stringify(report ?? '');
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = maxChars - headLen - 24;
  return `${text.slice(0, headLen)}\n... [已压缩 ${text.length - maxChars} 字符] ...\n${text.slice(-tailLen)}`;
}

/**
 * 构建全局架构摘要（固定小体积，所有下游任务共享）。
 */
export function buildArchitectureSummary(frozenContract) {
  return {
    project: frozenContract.project,
    specId: frozenContract.specId,
    contractVersion: frozenContract.version,
    contractDigest: frozenContract.digest,
    modules: frozenContract.modules.map(m => ({
      id: m.id,
      title: m.title,
      kind: m.kind,
      apis: m.apis,
      dependencies: m.dependencies,
      contractDependencies: m.contractDependencies,
      acceptanceIds: m.acceptanceIds,
    })),
    stateMachines: frozenContract.stateMachines,
    httpErrorCodes: frozenContract.httpErrorCodes,
    technicalDecisions: frozenContract.technicalDecisions,
  };
}

/**
 * 构建结构化任务交接记录（只传直接依赖的导出签名与摘要，不整包堆砌历史全文）。
 */
export function buildStructuredHandoff({ taskId, role, files = [], summary = '', testResult = null, contractDigest }) {
  return {
    taskId,
    role,
    contractDigest,
    summary: String(summary || '').slice(0, 400),
    files: files.map(f => ({
      path: f.path,
      bytes: Buffer.byteLength(f.content || '', 'utf8'),
      sha256: createHash('sha256').update(f.content || '').digest('hex').slice(0, 16),
      exports: extractExportNames(f.content || ''),
    })),
    testSummary: testResult
      ? { passed: testResult.passed, failed: testResult.failed, exitCode: testResult.exitCode }
      : null,
    handedOffAt: new Date().toISOString(),
  };
}

function extractExportNames(code) {
  const names = new Set();
  for (const m of code.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of code.matchAll(/\bmodule\.exports\s*=\s*\{([^}]+)\}/g)) {
    for (const key of m[1].split(',').map(s => s.trim().split(':')[0].trim())) {
      if (/^[A-Za-z0-9_$]+$/.test(key)) names.add(key);
    }
  }
  return [...names].slice(0, 30);
}

/**
 * 槽位预算上下文装配器：
 * 按优先级（required > high > medium > low）装配最小必要上下文，超限时确定性裁剪低优先级槽位。
 */
export function assembleTaskContext({
  frozenContract,
  task,
  directHandoffs = [],
  reworkHistory = [],
  existingFiles = [],
  tokenBudget = 12000,
}) {
  const slots = [
    {
      name: 'architecture_summary',
      priority: 'required',
      value: buildArchitectureSummary(frozenContract),
    },
    {
      name: 'task_spec',
      priority: 'required',
      value: {
        id: task.id,
        title: task.title,
        role: task.role,
        moduleId: task.moduleId,
        writeScopes: task.writeScopes,
        acceptanceIds: task.acceptanceIds,
        acceptanceCriteria: (frozenContract.acceptanceCriteria ?? []).filter(a =>
          (task.acceptanceIds ?? []).includes(a.id),
        ),
      },
    },
    {
      name: 'frozen_contract_files',
      priority: 'high',
      value: (frozenContract.contractFiles ?? []).map(f => ({
        path: f.path,
        content: f.content,
      })),
    },
    {
      name: 'direct_handoffs',
      priority: 'high',
      value: directHandoffs,
    },
    {
      name: 'existing_files',
      priority: 'medium',
      value: existingFiles.map(f => ({ path: f.path, content: f.content })),
    },
    {
      name: 'rework_history',
      priority: 'low',
      value: reworkHistory.slice(-4).map(r => compressReport(r, 500)),
    },
  ];

  const trimmed = [];
  const totalTokens = () => slots.reduce((sum, s) => sum + estimateTokens(s.value), 0);

  if (totalTokens() > tokenBudget) {
    for (const prio of ['low', 'medium']) {
      for (const slot of slots) {
        if (slot.priority !== prio || totalTokens() <= tokenBudget) continue;
        if (Array.isArray(slot.value) && slot.value.length) {
          slot.value = slot.value.map(item =>
            typeof item === 'string'
              ? compressReport(item, 240)
              : item?.content
                ? { ...item, content: compressReport(item.content, 1600) }
                : item,
          );
          trimmed.push(slot.name);
        }
      }
    }
  }

  const assembled = Object.fromEntries(slots.map(s => [s.name, s.value]));
  return {
    context: assembled,
    estimatedTokens: totalTokens(),
    tokenBudget,
    trimmedSlots: trimmed,
  };
}

/**
 * 产物复用判定：若任务关联的契约摘要与前置产物指纹均未变化且任务已通过真实测试，则直接复用。
 */
export function canReuseVerifiedArtifact(taskRecord, { contractDigest, upstreamDigests = {} }) {
  if (!taskRecord || taskRecord.status !== 'done' || taskRecord.verified !== true) return false;
  if (taskRecord.contractDigest !== contractDigest) return false;
  const prevUp = taskRecord.upstreamDigests ?? {};
  const keys = Object.keys(upstreamDigests);
  if (keys.length !== Object.keys(prevUp).length) return false;
  return keys.every(k => prevUp[k] === upstreamDigests[k]);
}
