/**
 * 全自动编排控制器与原版「规格与编排」UI 适配层：
 * - 将后端 /api/auto/runs SSE 快照实时投影为原版 plan / arrangement / runtime / monitor.log
 * - 直接复用原版 Canvas 正交依赖图、光束动画、悬浮检视窗、六态徽章、右栏关键路径与顶栏「运行记录」
 * - 在原版视图栏扩展「拓扑与契约」与「缺陷与验收」两个同风格视图（信息量不低于 Harnessless）
 */

const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const statusLabels = {
  idle: '待启动',
  running: '全自动执行中',
  paused: '已暂停（断点已保存）',
  delivered: '验收通过 · 已交付',
  failed: '已停止（未通过交付门禁）',
  aborted: '已手动终止',
};

// 早期导出的汇总节点只声明了叶子节点，旧版调度器无法据此校验所有测试目标。
export function alignAutoPlan(plan) {
  const gate = plan.tasks.at(-1);
  if (gate?.output !== 'verified_deliverable_zip' || gate.test?.level !== 'e2e') return plan;
  const implementations = new Map(plan.tasks.filter(t => ['前端', '后端'].includes(t.role)).map(t => [t.id, t.output]));
  for (const t of plan.tasks) {
    if (t.role !== '测试') continue;
    if (t === gate) {
      t.inputs = [...new Set([...t.inputs, ...t.test.targets.map(id => implementations.get(id)).filter(Boolean)])];
    } else if (!t.test) {
      const targets = [...implementations.keys()].filter(id => t.inputs.includes(implementations.get(id)));
      if (targets.length) t.test = {level: 'e2e', targets};
    }
  }
  return plan;
}

/**
 * 将全自动引擎快照映射为原版工作台可直接渲染的 { plan, arrangement, runtime }。
 */
export function projectAutoStateToWorkbench(state) {
  const fc = state?.frozenContract;
  if (!fc || !Array.isArray(state.tasks) || !state.tasks.length) return null;

  const requirements = (fc.acceptanceCriteria?.length
    ? fc.acceptanceCriteria.map((ac, i) => ({
        id: `R${i + 1}`,
        acId: ac.id,
        text: `${ac.id} · ${ac.text}`,
        acceptance: ac.text,
      }))
    : [{ id: 'R1', acId: 'AC-01', text: fc.project, acceptance: '按设计规格验收' }]
  );
  const reqByAc = new Map(requirements.map(r => [r.acId, r.id]));

  const contractTaskId = 'T0';
  const tasks = [
    {
      id: contractTaskId,
      title: `Wave 0 契约冻结 · ${fc.specId} v${fc.version}`,
      role: '产品设计',
      kind: 'contract',
      requirements: requirements.map(r => r.id),
      inputs: [],
      output: 'frozen_contract_v' + fc.version,
      acceptance: `冻结共享契约与测试矩阵（SHA-256 ${String(fc.digest || '').slice(0, 12)}）`,
    },
  ];

  const outputByTaskId = new Map([[contractTaskId, 'frozen_contract_v' + fc.version]]);
  for (const t of state.tasks) {
    outputByTaskId.set(t.id, (t.moduleId || t.id).toLowerCase() + '_artifact');
  }

  for (const t of state.tasks) {
    const depIds = state.dependencies?.[t.id] ?? [];
    const reqIds = (t.acceptanceIds ?? []).map(ac => reqByAc.get(ac)).filter(Boolean);
    tasks.push({
      id: t.id,
      title: t.title,
      role: t.kind === 'frontend' ? '前端' : t.kind === 'verification' ? '测试' : '后端',
      requirements: reqIds.length ? reqIds : [requirements[0].id],
      inputs: [outputByTaskId.get(contractTaskId), ...depIds.map(d => outputByTaskId.get(d)).filter(Boolean)],
      output: outputByTaskId.get(t.id),
      acceptance: (t.acceptanceIds ?? []).join('、') || t.title,
    });
  }

  // 汇总节点：集成测试与打包交付（连接到尾节点，让依赖图完整闭环）
  const leafIds = state.tasks
    .map(t => t.id)
    .filter(id => !Object.values(state.dependencies || {}).some(deps => deps.includes(id)));
  const testTaskId = 'T' + (state.tasks.length + 1);
  tasks.push({
    id: testTaskId,
    title: '真实测试、视觉审查与干净打包交付',
    role: '测试',
    requirements: requirements.map(r => r.id),
    inputs: leafIds.map(id => outputByTaskId.get(id)).filter(Boolean),
    output: 'verified_deliverable_zip',
    acceptance: '全部自动化测试、双视口视觉审查与干净环境冷启复验通过',
    test: { level: 'e2e', targets: state.tasks.filter(t => t.kind !== 'verification').map(t => t.id) },
  });

  const plan = alignAutoPlan({ project: fc.project, requirements, tasks });
  // 构造与原版 schedule() 兼容的 arrangement
  const dependencies = { [contractTaskId]: [] };
  const edges = [];
  for (const t of state.tasks) {
    const parents = [contractTaskId, ...(state.dependencies?.[t.id] ?? [])];
    dependencies[t.id] = [...new Set(parents)];
    for (const p of dependencies[t.id]) {
      edges.push({ from: p, to: t.id, artifact: outputByTaskId.get(p) });
    }
  }
  dependencies[testTaskId] = [...new Set([...leafIds, ...tasks.at(-1).test.targets])];
  for (const p of dependencies[testTaskId]) {
    edges.push({ from: p, to: testTaskId, artifact: outputByTaskId.get(p) });
  }

  const rounds = [
    [contractTaskId],
    ...(state.waves || []).map(w => [...w.taskIds]),
    [testTaskId],
  ];
  const arrangement = {
    capacity: Math.max(1, ...(rounds.map(r => r.length))),
    rounds,
    dependencies,
    edges,
  };

  // 构造六态 runtime，驱动原版 Canvas 节点徽章与脉冲状态
  const runtime = {};
  const stopped = ['failed', 'aborted'].includes(state.status);
  const mapStageStatus = s => {
    if (s === 'done' || s === 'failed') return s;
    if (s !== 'running') return 'pending';
    if (stopped) return 'failed';
    return state.status === 'paused' ? 'waiting' : 'running';
  };
  runtime[contractTaskId] = {
    status: mapStageStatus(state.stages?.contract_freeze?.status),
    attempts: 1,
    notes: [{ action: 'complete', note: `Wave 0 契约已冻结 v${fc.version}`, time: fc.frozenAt || new Date().toISOString() }],
  };
  for (const t of state.tasks) {
    const rec = state.taskRecords?.[t.id];
    const st = rec?.status || 'pending';
    const failedHere = state.status === 'failed' && state.currentStage === 'review_rework' &&
      (state.stopReason || '').includes(t.id);
    runtime[t.id] = {
      status: failedHere ? 'failed' : mapStageStatus(st),
      attempts: rec?.attempts || 0,
      notes: rec?.handoff
        ? [{ action: 'complete', note: String(rec.handoff.summary || '').slice(0, 2000), time: rec.handoff.handedOffAt || state.startedAt }]
        : [],
    };
  }
  const stage5 = state.stages?.real_testing_integration?.status;
  const stage6 = state.stages?.deploy_deliver?.status;
  runtime[testTaskId] = {
    status: state.status === 'delivered'
      ? 'done'
      : stage5 === 'failed' || stage6 === 'failed'
        ? 'failed'
        : stage5 === 'running' || stage6 === 'running'
          ? mapStageStatus('running')
          : 'pending',
    attempts: stage5 === 'pending' ? 0 : 1,
    notes: state.stopReason && (stage5 === 'failed' || stage6 === 'failed')
      ? [{ action: 'fail', note: state.stopReason.slice(0, 2000), time: state.finishedAt || state.startedAt }] : [],
  };

  return {
    plan,
    arrangement,
    runtime,
  };
}

/**
 * 渲染「拓扑与契约」原生风格视图（9 角色 Agent 层级、路由决策依据、Wave 0 冻结契约）。
 */
export function renderTopologyView(container, state) {
  if (!state) {
    container.innerHTML = '<p class="hint">启动全自动开发后，将在此展示分层 Agent 拓扑、动态路由决策依据与 Wave 0 冻结契约。</p>';
    return;
  }
  const roles = state.agentHierarchy || [];
  const decisions = state.topologyDecisions || [];
  const fc = state.frozenContract;

  container.innerHTML = `
    <div class="auto-native-view">
      <section class="auto-card">
        <h3>分层 Agent 层级与角色激活状态</h3>
        <div class="auto-hierarchy">
          ${roles.map(r => `
            <div class="auto-role-card" data-active="${r.active ? 'true' : 'false'}">
              <div class="auto-role-head">
                <strong>${esc(r.name)}</strong>
                <span>L${r.layer}${r.mergedInto ? ` → ${esc(r.mergedInto)}` : r.active ? ' · 激活' : ' · 待命'}</span>
              </div>
              <p>${esc(r.duty)}</p>
            </div>
          `).join('')}
        </div>
      </section>
      <div class="auto-grid">
        <section class="auto-card">
          <h3>动态调度与路由决策记录</h3>
          ${decisions.length ? `<ul class="auto-list">${decisions.map(d =>
            `<li><strong>${esc(d.topology)}</strong>（并发上限 ${d.maxConcurrency} · <code>${esc(d.effect)}</code>）<br>${esc(d.rationale)}</li>`
          ).join('')}</ul>` : '<p class="hint">等待路由决策…</p>'}
        </section>
        <section class="auto-card">
          <h3>Wave 0 冻结契约${fc ? `（${esc(fc.specId)} v${fc.version} · ${esc(String(fc.digest || '').slice(0, 12))}）` : ''}</h3>
          ${fc ? `
            <p class="hint">模块数：${fc.modules?.length ?? 0} · API 数：${fc.apis?.length ?? 0} · 验收标准：${fc.acceptanceCriteria?.length ?? 0} · 校验：${fc.verification?.passed ? '通过' : '未通过'}</p>
            <ul class="auto-list">
              ${(fc.technicalDecisions || []).map(td => `<li><strong>${esc(td.id)}</strong>：${esc(td.rule)}</li>`).join('')}
              ${(fc.stateMachines || []).map(sm => `<li><strong>状态机</strong>：${esc(sm.raw)}</li>`).join('')}
            </ul>
          ` : '<p class="hint">等待 Wave 0 冻结契约…</p>'}
        </section>
      </div>
    </div>
  `;
}

/**
 * 渲染「缺陷与验收」原生风格视图（预算续跑、测试通过率、逐条缺陷核销、四级返工、AC 覆盖矩阵与交付复验）。
 */
export function renderQualityView(container, state) {
  if (!state) {
    container.innerHTML = '<p class="hint">启动全自动开发后，将在此展示预算与续跑、逐条缺陷核销台账、四级返工升级、AC 覆盖矩阵与干净环境复验结果。</p>';
    return;
  }
  const b = state.budget || {};
  const m = state.metrics || {};
  const ds = state.defectSummary || { total: 0, closed: 0, open: 0 };
  const defects = state.defects?.items || [];
  const events = state.rework?.events || [];
  const matrix = state.testMatrix || [];
  const dv = state.deliveryVerification;

  container.innerHTML = `
    <div class="auto-native-view">
      <div class="auto-metrics">
        <div class="auto-kpi"><span>模型调用</span><strong>${b.totalUsage?.calls ?? 0} 次（第 ${b.roundNumber ?? 1} 轮）</strong></div>
        <div class="auto-kpi"><span>累计估算费用</span><strong>¥${(b.totalCostYuan ?? 0).toFixed(4)}</strong></div>
        <div class="auto-kpi"><span>单轮自动续跑</span><strong>${b.roundRollovers?.length ?? 0} 次</strong></div>
        <div class="auto-kpi"><span>真实测试通过率</span><strong>${m.passedTests ?? 0}/${m.totalTests ?? 0} (${m.passRate ?? 0}%)</strong></div>
        <div class="auto-kpi"><span>AC 验收覆盖</span><strong>${m.acPassed ?? 0}/${m.acTotal ?? 0}</strong></div>
        <div class="auto-kpi"><span>逐条缺陷核销</span><strong>${ds.closed}/${ds.total} 已关闭</strong></div>
      </div>
      <div class="auto-grid auto-ledger">
        <section class="auto-card">
          <h3>逐条缺陷核销台账</h3>
          ${defects.length ? `<table class="auto-table"><thead><tr><th>编号</th><th>类型</th><th>责任</th><th>需求</th><th>状态</th><th>重试</th><th>描述</th></tr></thead><tbody>` +
            defects.map(d => `<tr>
              <td>${esc(d.defect_id)}</td><td>${esc(d.defect_type)}</td><td>${esc(d.owner_agent)}</td>
              <td>${esc((d.requirement_ids || []).join(', ') || '-')}</td>
              <td><span class="auto-badge" data-status="${esc(d.status)}">${esc(d.status)}</span></td>
              <td>${d.retry_count}</td><td>${esc(d.description)}</td>
            </tr>`).join('') + '</tbody></table>' : '<p class="hint">暂无缺陷记录。</p>'}
        </section>
        <section class="auto-card">
          <h3>四级返工与升级记录</h3>
          ${events.length ? `<ul class="auto-list">${events.slice(-25).reverse().map(e =>
            `<li><strong>${esc(e.taskId)}</strong> · ${esc(e.tierLabel || '')} · <code>${esc(e.action)}</code>：${esc(e.reason || e.note || '')}</li>`
          ).join('')}</ul>` : '<p class="hint">暂无返工或升级记录。</p>'}
        </section>
      </div>
      <section class="auto-card">
        <h3>需求与验收标准覆盖矩阵（AC-01 ~ AC-${String(matrix.length).padStart(2, '0')}）</h3>
        ${matrix.length ? `<table class="auto-table"><thead><tr><th>编号</th><th>模块</th><th>状态</th><th>验收标准</th><th>实测用例</th></tr></thead><tbody>` +
          matrix.map(r => `<tr>
            <td>${esc(r.acId)}</td><td>${esc(r.moduleId)}</td>
            <td><span class="auto-badge" data-status="${esc(r.status)}">${esc(r.status)}</span></td>
            <td>${esc(r.criterion)}</td><td>${r.matchedCases?.length ?? 0}</td>
          </tr>`).join('') + '</tbody></table>' : '<p class="hint">等待 Wave 0 解析验收矩阵…</p>'}
      </section>
      ${dv ? `<section class="auto-card">
        <h3>干净环境解包冷启复验</h3>
        <p class="hint">归档校验：${dv.manifestValid ? '通过' : '失败'} · 干净环境测试：${dv.testsPassed ? '通过' : '失败'} · 冷启探活：${dv.coldStartPassed ? `通过 (HTTP ${dv.healthStatus ?? 200})` : '失败'} · 打包文件数：${dv.fileCount}</p>
      </section>` : ''}
    </div>
  `;
}

export function canRetryCheckpoint(state, spec) {
  const prior = {
    review_rework: 'coding_selfcheck',
    real_testing_integration: 'review_rework',
    deploy_deliver: 'real_testing_integration',
  };
  return Boolean(spec && ['failed','aborted'].includes(state?.status) &&
    state.frozenContract?.specId === 'RET-001' && state.frozenContract?.specVersion === 'v1.1' &&
    Object.hasOwn(prior, state.currentStage) && state.lastSucceededStage === prior[state.currentStage]);
}

export function createAutoPanel(barEl, { apiBase = '', getApiKey = () => '', ensureReady = async () => true, onState = () => {}, onClear = () => {}, localOnly = false, resolveSpec = async () => '' } = {}) {
  if (!barEl) return { startFromSpec: async () => {}, refresh() {}, hide() {}, getState: () => null };

  const globalBudgetInput = document.getElementById('auto-global-budget');
  const roundCallsInput = document.getElementById('auto-round-calls');
  const pauseBtn = barEl.querySelector('#auto-pause-btn');
  const resumeBtn = barEl.querySelector('#auto-resume-btn');
  const abortBtn = barEl.querySelector('#auto-abort-btn');
  const downloadBtn = barEl.querySelector('#auto-download-btn');
  const runSelect = barEl.querySelector('#auto-run-select');
  const statusBanner = barEl.querySelector('#auto-status-banner');
  const stopBox = barEl.querySelector('#auto-stop-box');
  const stagesEl = barEl.querySelector('#auto-stages');

  let currentRunId = null;
  let currentState = null;
  let eventSource = null;
  let selection = 0;
  let sourceSpec = '';
  let starting = false;

  function closeStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  const finished = status => ['delivered', 'failed', 'aborted'].includes(status);
  function runLabel(run) {
    const project = run.frozenContract?.project || run.project || (finished(run.status) ? '规格未冻结' : '解析中');
    return `${run.runId} · ${project} · ${run.status}`;
  }

  function syncOption(state) {
    let option = [...runSelect.options].find(item => item.value === state.runId);
    if (!option) {
      option = new Option('', state.runId);
      runSelect.add(option, 1);
    }
    option.textContent = runLabel(state);
    runSelect.value = state.runId;
  }

  function applyState(state) {
    if (!state) return;
    currentState = state;
    currentRunId = state.runId;
    syncOption(state);
    if (finished(state.status)) closeStream();
    barEl.hidden = false;

    const active = state.status === 'running';
    const paused = state.status === 'paused';
    pauseBtn.disabled = localOnly || !active;
    const retry = !localOnly && canRetryCheckpoint(state, sourceSpec);
    resumeBtn.textContent = retry ? '断点续跑' : '继续';
    resumeBtn.title = retry ? '核对原始规格和文件，沿用原预算继续调用模型' : '';
    resumeBtn.disabled = localOnly || !(paused || retry);
    abortBtn.disabled = localOnly || !(active || paused);
    downloadBtn.hidden = !state.archivePath;
    if (state.archivePath) {
      downloadBtn.href = `${apiBase}/api/auto/runs/${encodeURIComponent(state.runId)}/download`;
    }

    const topo = state.topologyDecisions?.at(-1);
    const b = state.budget || {};
    statusBanner.textContent = `${statusLabels[state.status] || state.status}` +
      (topo ? ` · ${topo.topology}` : '') +
      ` · ${b.totalUsage?.calls ?? 0} 次 / ¥${(b.totalCostYuan ?? 0).toFixed(4)}`;

    if (state.stopReason || (state.recoveryPoint && !active)) {
      stopBox.hidden = false;
      const reason = state.stopReason || '恢复点';
      const info = reason + (state.recoveryPoint && !active ? '\n恢复点：' + state.recoveryPoint : '');
      if (info.length > 110) {
        const expanded = stopBox.querySelector('details')?.open && stopBox.dataset.run === state.runId;
        stopBox.dataset.run = state.runId;
        stopBox.innerHTML = `<details${expanded ? ' open' : ''}><summary>${esc(reason.split('\n')[0].slice(0, 74))} · 查看详情</summary><pre>${esc(info)}</pre></details>`;
      } else stopBox.textContent = info;
    } else {
      stopBox.hidden = true;
    }

    const stageList = Object.values(state.stages || {});
    stagesEl.innerHTML = stageList.map(s => `
      <div class="auto-stage-pill" data-status="${esc(s.status)}">
        <span class="auto-stage-dot"></span>
        <span>${esc(s.label)}</span>
        <small>${esc(s.status)}</small>
      </div>
    `).join('');

    onState(state, sourceSpec);
  }

  function connectStream(runId) {
    closeStream();
    if (finished(currentState?.status)) return;
    currentRunId = runId;
    eventSource = new EventSource(`${apiBase}/api/auto/runs/${encodeURIComponent(runId)}/stream`);
    const stream = eventSource;
    eventSource.onerror = () => {
      if (eventSource !== stream) return;
      statusBanner.textContent = '实时连接中断，请重新选择运行记录';
      if (stream.readyState === EventSource.CLOSED) void refreshRunsList();
    };
    eventSource.onmessage = ev => {
      if (eventSource !== stream) return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.state?.runId === currentRunId) applyState(msg.state);
      } catch (error) {
        statusBanner.textContent = '刷新运行状态失败：' + error.message;
      }
    };
  }

  async function refreshRunsList(preferredId = '') {
    const version = selection;
    try {
      const res = await fetch(`${apiBase}/api/auto/runs`);
      if (!res.ok) throw new Error('读取历史运行失败');
      const { runs = [] } = await res.json();
      if (selection !== version && !currentRunId && !runSelect.options.length) preferredId = '';
      else if (selection !== version) return;
      runSelect.replaceChildren(new Option('选择历史运行…', ''), ...runs.map(r => new Option(runLabel(r), r.runId)));
      if (currentState) syncOption(currentState);
      else if (runs.length) barEl.hidden = false;
      const selected = preferredId || (version === selection && !currentState && runs.find(r => ['running', 'paused'].includes(r.status))?.runId);
      if (selected) await selectRun(selected);
    } catch (error) {
      barEl.hidden = false;
      statusBanner.textContent = '运行列表不可用：' + error.message;
    }
  }

  function detach() {
    selection++;
    closeStream();
    currentState = currentRunId = null;
    sourceSpec = '';
    runSelect.value = '';
    pauseBtn.disabled = resumeBtn.disabled = abortBtn.disabled = true;
    stopBox.hidden = downloadBtn.hidden = true;
    downloadBtn.removeAttribute('href');
    stagesEl.replaceChildren();
    statusBanner.textContent = '';
    barEl.hidden = runSelect.options.length <= 1;
  }

  async function selectRun(id) {
    detach();
    onClear();
    if (!id) return;
    const version = selection;
    runSelect.value = id;
    barEl.hidden = false;
    statusBanner.textContent = '正在读取运行记录…';
    try {
      const res = await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok || data.runId !== id) throw new Error(data.error || '运行记录不匹配');
      const original = await resolveSpec(data);
      if (selection !== version) return;
      sourceSpec = original;
      applyState(data);
      connectStream(id);
    } catch (error) {
      if (selection !== version) return;
      runSelect.value = '';
      statusBanner.textContent = '读取失败：' + error.message;
    }
  }

  runSelect.addEventListener('change', () => selectRun(runSelect.value));

  async function startFromSpec(specText, resumeRunId) {
    if (localOnly) throw new Error('本地查看模式已禁用付费调用');
    if (starting) throw new Error('正在启动，请勿重复提交');
    starting = true;
    runSelect.disabled = true;
    try {
      const res = await fetch(`${apiBase}/api/auto/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          specText,
          resumeRunId,
          apiKey: getApiKey() || undefined,
          manualDebug: false,
          limits: {
            globalBudgetFen: Math.max(100, Math.round(Number(globalBudgetInput?.value || 15) * 100)),
            roundMaxCalls: Math.max(4, Number(roundCallsInput?.value || 12)),
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '启动全自动运行失败');
      detach();
      onClear();
      sourceSpec = specText;
      applyState(data);
      connectStream(data.runId);
      await refreshRunsList();
      return data;
    } finally {
      starting = false;
      runSelect.disabled = false;
    }
  }

  for (const [button, action] of [[pauseBtn, 'pause'], [resumeBtn, 'resume'], [abortBtn, 'abort']]) {
    button.addEventListener('click', async () => {
      if (localOnly || !currentRunId || button.disabled) return;
      const version = selection;
      button.disabled = true;
      try {
        if (action === 'resume' && canRetryCheckpoint(currentState, sourceSpec)) {
          const id = currentRunId;
          const limit = currentState.budget?.limits?.globalBudgetFen;
          if (!await ensureReady() || version !== selection ||
              !confirm(`继续 ${id}？将核对原文件并调用 DeepSeek，沿用原总预算 ¥${(limit/100).toFixed(2)}，已计用量不会清零。`)) {
            if (version === selection) button.disabled = false;
            return;
          }
          await startFromSpec(sourceSpec, id);
          return;
        }
        const res = await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(currentRunId)}/${action}`, { method: 'POST' });
        const data = await res.json();
        if (version !== selection || finished(currentState?.status)) return;
        if (!res.ok) throw new Error(data.error || '服务未响应');
        applyState(data);
      } catch (error) {
        if (version !== selection) return;
        button.disabled = false;
        statusBanner.textContent = '操作失败：' + error.message;
      }
    });
  }

  return {
    startFromSpec,
    refresh: refreshRunsList,
    detach,
    getState: () => currentState,
    closeStream,
  };
}
