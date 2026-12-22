import { createHash } from 'node:crypto';

/**
 * 分层智能体角色注册表（覆盖 Chief / Router / Architect / 主 Dev / Worker / Test / Review / Integration / Delivery）。
 */
export const AGENT_ROLES = Object.freeze({
  chief: {
    id: 'chief',
    name: 'Chief Agent',
    layer: 0,
    parent: null,
    duty: '负责全局目标、进度推进、总预算控制、熔断与四级异常重规划决策。',
  },
  router: {
    id: 'router',
    name: 'Router Agent',
    layer: 1,
    parent: 'chief',
    duty: '负责任务拆解、依赖分析、写范围冲突检测与动态拓扑调度。',
  },
  architect: {
    id: 'architect',
    name: 'Architect Agent',
    layer: 1,
    parent: 'chief',
    duty: '负责架构设计、公共接口定义、Wave 0 契约冻结与契约变更影响评估。',
  },
  lead_dev: {
    id: 'lead_dev',
    name: '主 Dev Agent',
    layer: 2,
    parent: 'router',
    duty: '负责模块内任务分配、跨模块接口协调、二级根因分析与局部返工方案调整。',
  },
  worker: {
    id: 'worker',
    name: 'Worker Agent',
    layer: 3,
    parent: 'lead_dev',
    duty: '负责受控工作区内的代码实现、自检与一级定向修复。',
  },
  test: {
    id: 'test',
    name: 'Test Agent',
    layer: 2,
    parent: 'router',
    duty: '负责生成并真实执行单元、API、集成、端到端与视觉测试，采集可追溯证据。',
  },
  review: {
    id: 'review',
    name: 'Review Agent',
    layer: 2,
    parent: 'chief',
    duty: '负责独立代码评审、三级缺陷裁决（代码/测试/契约/需求歧义）与逐条缺陷复核。',
  },
  integration: {
    id: 'integration',
    name: 'Integration Agent',
    layer: 2,
    parent: 'router',
    duty: '负责模块集成、依赖安装、工程构建与跨模块回归验证。',
  },
  delivery: {
    id: 'delivery',
    name: 'Delivery Agent',
    layer: 1,
    parent: 'chief',
    duty: '负责本地部署启动、最终验收、脱敏打包、干净环境冷启复验与交付报告输出。',
  },
});

export const TOPOLOGY_KINDS = Object.freeze({
  CONTRACT_FREEZE: 'contract_freeze',
  SINGLE_DEV_SERIAL: 'single_dev_serial',
  LAYERED_PARALLEL: 'layered_parallel',
  CONFLICT_SERIALIZED: 'conflict_serialized',
  INDEPENDENT_COUNCIL: 'independent_council',
});

function normalizeScope(scope) {
  return String(scope || '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .replace(/\/\*\*$/, '')
    .replace(/\/\*$/, '');
}

/**
 * 判断两个文件/目录写范围是否重叠。
 */
export function scopesOverlap(a, b) {
  const left = normalizeScope(a);
  const right = normalizeScope(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left === '*' || right === '*') return true;
  return left.startsWith(right + '/') || right.startsWith(left + '/');
}

/**
 * 检测一组待并行任务之间的写范围冲突对。
 */
export function detectWriteScopeConflicts(tasks) {
  const conflicts = [];
  const items = tasks.map(task => ({
    id: task.id,
    scopes: (Array.isArray(task.writeScopes) && task.writeScopes.length
      ? task.writeScopes
      : task.output ? [task.output] : []
    ).map(normalizeScope).filter(Boolean),
  }));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const overlapped = [];
      for (const s1 of items[i].scopes) {
        for (const s2 of items[j].scopes) {
          if (scopesOverlap(s1, s2)) overlapped.push(`${s1} <-> ${s2}`);
        }
      }
      if (overlapped.length) {
        conflicts.push({
          taskA: items[i].id,
          taskB: items[j].id,
          overlaps: [...new Set(overlapped)],
        });
      }
    }
  }
  return conflicts;
}

/**
 * 确定性拓扑决策函数（参考 Harnessless execution-topology-router）。
 * 每次决策都会记录输入指纹、理由代码与中文策略依据。
 */
export function decideTopology(facts = {}) {
  const normalized = {
    stage: facts.stage || 'implementation',
    moduleCount: Number(facts.moduleCount ?? 0),
    taskCount: Number(facts.taskCount ?? 0),
    predictedFileCount: Number(facts.predictedFileCount ?? 0),
    contractFrozen: Boolean(facts.contractFrozen),
    contractVerified: Boolean(facts.contractVerified),
    sharedPrivateState: Boolean(facts.sharedPrivateState),
    writeConflicts: Array.isArray(facts.writeConflicts) ? facts.writeConflicts : [],
    consecutiveFailures: Number(facts.consecutiveFailures ?? 0),
    repeatedErrorFingerprints: Number(facts.repeatedErrorFingerprints ?? 0),
    maxConcurrency: Math.max(1, Math.min(8, Number(facts.maxConcurrency ?? 4))),
  };

  const inputHash = createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
    .slice(0, 16);

  const decide = ({ topology, activeRoles, mergedRoles = {}, maxConcurrency, effect, reasonCodes, rationale }) => ({
    topology,
    activeRoles,
    mergedRoles,
    maxConcurrency,
    effect,
    reasonCodes,
    rationale,
    facts: normalized,
    inputHash,
    decidedAt: new Date().toISOString(),
  });

  // 1. 连续失败或重复错误指纹 -> 升级独立评审裁决 / Chief 重规划
  if (normalized.repeatedErrorFingerprints >= 2 || normalized.consecutiveFailures >= 2) {
    return decide({
      topology: TOPOLOGY_KINDS.INDEPENDENT_COUNCIL,
      activeRoles: ['chief', 'review', 'lead_dev', 'test'],
      maxConcurrency: 1,
      effect: 'escalate_independent_review',
      reasonCodes: [
        ...(normalized.repeatedErrorFingerprints >= 2 ? ['repeated_error_fingerprint'] : []),
        ...(normalized.consecutiveFailures >= 2 ? ['consecutive_failures_threshold'] : []),
      ],
      rationale: '检测到连续失败或重复错误指纹，暂停并行扩写并切换至独立评审与 Chief 裁决模式，防止同类提示词空转。',
    });
  }

  // 2. Wave 0 契约阶段或契约未冻结 -> 单架构师先冻结契约
  if (normalized.stage === 'contract' || !normalized.contractFrozen || !normalized.contractVerified) {
    return decide({
      topology: TOPOLOGY_KINDS.CONTRACT_FREEZE,
      activeRoles: ['chief', 'router', 'architect'],
      maxConcurrency: 1,
      effect: 'freeze_contract_first',
      reasonCodes: [
        normalized.stage === 'contract' ? 'wave0_contract_stage' : 'contract_not_frozen_or_unverified',
      ],
      rationale: '公共契约尚未冻结或未通过一致性校验，优先由 Architect Agent 串行完成 Wave 0 契约冻结与校验。',
    });
  }

  // 3. 轻量项目（模块数 <= 2 或 任务数 <= 3 或 预计文件 <= 4 或共享私有状态）-> 合并为单 Dev 串行
  if (
    normalized.moduleCount <= 2 ||
    normalized.taskCount <= 3 ||
    (normalized.predictedFileCount > 0 && normalized.predictedFileCount <= 4) ||
    normalized.sharedPrivateState
  ) {
    const reasons = [];
    if (normalized.moduleCount <= 2) reasons.push('lightweight_module_count');
    if (normalized.taskCount <= 3) reasons.push('lightweight_task_count');
    if (normalized.predictedFileCount > 0 && normalized.predictedFileCount <= 4) reasons.push('small_file_footprint');
    if (normalized.sharedPrivateState) reasons.push('shared_private_state');
    return decide({
      topology: TOPOLOGY_KINDS.SINGLE_DEV_SERIAL,
      activeRoles: ['chief', 'router', 'architect', 'worker', 'test', 'review', 'delivery'],
      mergedRoles: {
        lead_dev: 'worker',
        integration: 'delivery',
      },
      maxConcurrency: 1,
      effect: 'single_dev_serial',
      reasonCodes: reasons,
      rationale: '项目规模轻量或存在共享私有状态，合并主 Dev 与 Worker 为单 Dev 串行开发，减少协调与上下文开销。',
    });
  }

  // 4. 复杂项目且存在写范围冲突 -> 仅将冲突子集串行化，其余保持分层并行
  if (normalized.writeConflicts.length > 0) {
    return decide({
      topology: TOPOLOGY_KINDS.CONFLICT_SERIALIZED,
      activeRoles: Object.keys(AGENT_ROLES),
      maxConcurrency: normalized.maxConcurrency,
      effect: 'serialize_conflicting_subset',
      reasonCodes: ['layered_multi_module', 'write_scope_conflict_detected'],
      rationale: `多模块项目已冻结契约，检测到 ${normalized.writeConflicts.length} 组写范围冲突；仅将冲突子集转为串行，无冲突模块继续分层并行。`,
    });
  }

  // 5. 复杂项目、契约已冻结且写范围互不重叠 -> 全角色分层并行编排
  return decide({
    topology: TOPOLOGY_KINDS.LAYERED_PARALLEL,
    activeRoles: Object.keys(AGENT_ROLES),
    maxConcurrency: normalized.maxConcurrency,
    effect: 'parallel_disjoint_modules',
    reasonCodes: ['layered_multi_module', 'contract_frozen_verified', 'disjoint_write_scopes'],
    rationale: `项目包含 ${normalized.moduleCount} 个模块且 Wave 0 契约已冻结验证，写范围互不重叠，启用完整分层并行编排（上限 ${normalized.maxConcurrency}）。`,
  });
}

/**
 * 计算基于关键路径 + 写范围冲突局部串行化的真实执行波次（Waves）。
 * 冲突检测只会拆开有写范围重叠的任务，非冲突任务保持在同一并行波次。
 */
export function planExecutionWaves(tasks, dependencies, { maxConcurrency = 4 } = {}) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const children = new Map(tasks.map(t => [t.id, []]));
  for (const task of tasks) {
    for (const parent of dependencies[task.id] ?? []) {
      children.get(parent)?.push(task.id);
    }
  }
  const heightMemo = new Map();
  function height(id) {
    if (heightMemo.has(id)) return heightMemo.get(id);
    heightMemo.set(id, 0);
    let best = 1;
    for (const child of children.get(id) ?? []) {
      best = Math.max(best, 1 + height(child));
    }
    heightMemo.set(id, best);
    return best;
  }
  const indexMap = new Map(tasks.map((t, i) => [t.id, i]));
  const prioritySort = (a, b) => height(b) - height(a) || indexMap.get(a) - indexMap.get(b);

  const completed = new Set();
  const waves = [];
  const conflictLog = [];

  while (completed.size < tasks.length) {
    const ready = tasks
      .filter(t => !completed.has(t.id) && (dependencies[t.id] ?? []).every(p => completed.has(p)))
      .map(t => t.id)
      .sort(prioritySort);

    if (!ready.length) {
      const remaining = tasks.filter(t => !completed.has(t.id)).map(t => t.id);
      throw new Error(`任务依赖存在循环或缺失前置，无法调度：${remaining.join('、')}`);
    }

    const wave = [];
    const deferredByConflict = [];
    for (const id of ready) {
      if (wave.length >= maxConcurrency) break;
      const candidate = byId.get(id);
      const selectedTasks = wave.map(wId => byId.get(wId));
      const conflicts = detectWriteScopeConflicts([...selectedTasks, candidate]).filter(
        c => c.taskA === id || c.taskB === id,
      );
      if (conflicts.length > 0) {
        deferredByConflict.push({ taskId: id, conflicts });
        continue;
      }
      wave.push(id);
    }

    // 兜底：若全部因冲突被跳过（理论上不会，因为第一个总能入队），强行取首个
    if (!wave.length) wave.push(ready[0]);

    if (deferredByConflict.length) {
      conflictLog.push({
        waveIndex: waves.length + 1,
        selected: [...wave],
        deferred: deferredByConflict,
      });
    }

    waves.push({
      wave: waves.length + 1,
      taskIds: wave,
      parallel: wave.length > 1,
      serializedDueToConflict: deferredByConflict.map(d => d.taskId),
    });
    for (const id of wave) completed.add(id);
  }

  return { waves, conflictLog };
}

/**
 * 构建用于工作台可视化的 Agent 层级树结构。
 */
export function buildAgentHierarchy(decision) {
  const active = new Set(decision?.activeRoles ?? Object.keys(AGENT_ROLES));
  const merged = decision?.mergedRoles ?? {};
  return Object.values(AGENT_ROLES).map(role => ({
    ...role,
    active: active.has(role.id),
    mergedInto: merged[role.id] || null,
  }));
}
