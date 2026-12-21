/**
 * 全自动交付工作台面板（与后端 /api/auto/* 真实状态及 SSE 事件流实时同步）。
 */
export function createAutoPanel(root, { apiBase = '', getApiKey = () => '' } = {}) {
  if (!root) return { refresh() {} };

  const specInput = root.querySelector('#auto-spec-input');
  const fileInput = root.querySelector('#auto-spec-file');
  const globalBudgetInput = root.querySelector('#auto-global-budget');
  const roundCallsInput = root.querySelector('#auto-round-calls');
  const manualDebugInput = root.querySelector('#auto-manual-debug');
  const startBtn = root.querySelector('#auto-start-btn');
  const pauseBtn = root.querySelector('#auto-pause-btn');
  const resumeBtn = root.querySelector('#auto-resume-btn');
  const abortBtn = root.querySelector('#auto-abort-btn');
  const downloadBtn = root.querySelector('#auto-download-btn');
  const runSelect = root.querySelector('#auto-run-select');
  const statusBanner = root.querySelector('#auto-status-banner');
  const stopBox = root.querySelector('#auto-stop-box');
  const stagesEl = root.querySelector('#auto-stages');
  const metricsEl = root.querySelector('#auto-metrics');
  const hierarchyEl = root.querySelector('#auto-hierarchy');
  const dagEl = root.querySelector('#auto-dag');
  const defectsEl = root.querySelector('#auto-defects');
  const reworkEl = root.querySelector('#auto-rework');
  const acMatrixEl = root.querySelector('#auto-ac-matrix');
  const logsEl = root.querySelector('#auto-logs');

  let currentRunId = null;
  let currentState = null;
  let eventSource = null;

  const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

  const statusLabels = {
    idle: '待启动',
    running: '全自动执行中',
    paused: '已暂停（断点已保存）',
    delivered: '验收通过 · 已交付',
    failed: '已停止（未通过交付门禁）',
    aborted: '已手动终止',
  };

  function closeStream() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  function render(state) {
    currentState = state;
    if (!state) {
      statusBanner.textContent = '导入设计规格并点击「一键全自动执行」，系统将自主完成契约冻结、开发、评审、真实测试、部署与打包交付。';
      stopBox.hidden = true;
      pauseBtn.disabled = true;
      resumeBtn.disabled = true;
      abortBtn.disabled = true;
      downloadBtn.hidden = true;
      return;
    }

    const active = state.status === 'running';
    const paused = state.status === 'paused';
    pauseBtn.disabled = !active;
    resumeBtn.disabled = !paused;
    abortBtn.disabled = !(active || paused);
    downloadBtn.hidden = !state.archivePath;
    if (state.archivePath) {
      downloadBtn.href = `${apiBase}/api/auto/runs/${encodeURIComponent(state.runId)}/download`;
    }

    const topo = state.topologyDecisions?.at(-1);
    statusBanner.textContent = `运行 ${state.runId} · 状态：${statusLabels[state.status] || state.status}` +
      (topo ? ` · 当前拓扑：${topo.topology}` : '');

    if (state.stopReason || state.recoveryPoint) {
      stopBox.hidden = false;
      stopBox.innerHTML =
        `<strong>停止/状态说明：</strong>${esc(state.stopReason || '无')}` +
        (state.recoveryPoint ? `<br><strong>恢复点：</strong>${esc(state.recoveryPoint)}` : '');
    } else {
      stopBox.hidden = true;
    }

    // 1. 6 阶段进度
    const stageList = Object.values(state.stages || {});
    stagesEl.innerHTML = stageList.map(s => `
      <div class="auto-stage-pill" data-status="${esc(s.status)}">
        <span class="auto-stage-dot"></span>
        <span>${esc(s.label)}</span>
        <small>${esc(s.status)}</small>
      </div>
    `).join('');

    // 2. 核心指标（调用次数、费用、轮次续跑、测试通过率、AC 覆盖、缺陷核销）
    const b = state.budget || {};
    const m = state.metrics || {};
    const ds = state.defectSummary || { total: 0, closed: 0, open: 0 };
    metricsEl.innerHTML = `
      <div class="auto-kpi"><span>模型调用</span><strong>${b.totalUsage?.calls ?? 0} 次（第 ${b.roundNumber ?? 1} 轮）</strong></div>
      <div class="auto-kpi"><span>累计估算费用</span><strong>¥${(b.totalCostYuan ?? 0).toFixed(4)}</strong></div>
      <div class="auto-kpi"><span>自动续跑轮次</span><strong>${b.roundRollovers?.length ?? 0} 次</strong></div>
      <div class="auto-kpi"><span>测试通过率</span><strong>${m.passedTests ?? 0}/${m.totalTests ?? 0} (${m.passRate ?? 0}%)</strong></div>
      <div class="auto-kpi"><span>AC 验收覆盖</span><strong>${m.acPassed ?? 0}/${m.acTotal ?? 0}</strong></div>
      <div class="auto-kpi"><span>缺陷核销</span><strong>${ds.closed}/${ds.total} 已关闭</strong></div>
    `;

    // 3. Agent 层级图
    const roles = state.agentHierarchy || [];
    hierarchyEl.innerHTML = roles.map(r => `
      <div class="auto-role-card" data-active="${r.active ? 'true' : 'false'}">
        <div class="auto-role-head">
          <strong>${esc(r.name)}</strong>
          <span>L${r.layer}${r.mergedInto ? ` → 合并至 ${esc(r.mergedInto)}` : r.active ? ' · 激活' : ' · 待命'}</span>
        </div>
        <p>${esc(r.duty)}</p>
      </div>
    `).join('');

    // 4. 实时依赖图与执行波次
    const waves = state.waves || [];
    const byId = new Map((state.tasks || []).map(t => [t.id, t]));
    dagEl.innerHTML = waves.length
      ? waves.map(w => `
        <div class="auto-wave-col">
          <h4>Wave ${w.wave} ${w.parallel ? '（并行）' : '（串行）'}</h4>
          ${w.taskIds.map(id => {
            const t = byId.get(id);
            const rec = state.taskRecords?.[id];
            const deps = (state.dependencies?.[id] || []).join(', ') || '无前置';
            return `<div class="auto-task-node" data-status="${esc(rec?.status || 'pending')}">
              <strong>${esc(id)} · ${esc(t?.title || id)}</strong>
              <small>状态：${esc(rec?.status || 'pending')} · 前置：${esc(deps)} · Tier ${rec?.reworkTier ?? 1}</small>
            </div>`;
          }).join('')}
          ${w.serializedDueToConflict?.length ? `<p class="hint">写冲突局部串行：${esc(w.serializedDueToConflict.join('、'))}</p>` : ''}
        </div>
      `).join('')
      : '<p class="hint">等待进入 WBS 与依赖编排阶段…</p>';

    // 5. 逐条缺陷核销表
    const defects = state.defects?.items || [];
    defectsEl.innerHTML = defects.length
      ? `<table class="auto-table"><thead><tr><th>编号</th><th>类型</th><th>责任</th><th>需求</th><th>状态</th><th>重试</th><th>描述</th></tr></thead><tbody>` +
        defects.map(d => `<tr>
          <td>${esc(d.defect_id)}</td>
          <td>${esc(d.defect_type)}</td>
          <td>${esc(d.owner_agent)}</td>
          <td>${esc((d.requirement_ids || []).join(', ') || '-')}</td>
          <td><span class="auto-badge" data-status="${esc(d.status)}">${esc(d.status)}</span></td>
          <td>${d.retry_count}</td>
          <td>${esc(d.description)}</td>
        </tr>`).join('') + '</tbody></table>'
      : '<p class="hint">暂无缺陷记录。</p>';

    // 6. 返工与升级记录
    const events = state.rework?.events || [];
    reworkEl.innerHTML = events.length
      ? `<ul class="auto-list">${events.slice(-20).reverse().map(e =>
          `<li><strong>${esc(e.taskId)}</strong> · ${esc(e.tierLabel || '')} · <code>${esc(e.action)}</code>：${esc(e.reason || e.note || '')}</li>`
        ).join('')}</ul>`
      : '<p class="hint">暂无返工或升级记录。</p>';

    // 7. AC 覆盖矩阵
    const matrix = state.testMatrix || [];
    acMatrixEl.innerHTML = matrix.length
      ? `<table class="auto-table"><thead><tr><th>AC</th><th>模块</th><th>状态</th><th>验收标准</th><th>用例数</th></tr></thead><tbody>` +
        matrix.map(r => `<tr>
          <td>${esc(r.acId)}</td>
          <td>${esc(r.moduleId)}</td>
          <td><span class="auto-badge" data-status="${esc(r.status)}">${esc(r.status)}</span></td>
          <td>${esc(r.criterion)}</td>
          <td>${r.matchedCases?.length ?? 0}</td>
        </tr>`).join('') + '</tbody></table>'
      : '<p class="hint">等待 Wave 0 解析验收矩阵…</p>';

    // 8. 实时日志
    const logs = state.logs || [];
    logsEl.innerHTML = logs.slice(-80).reverse().map(l =>
      `<div class="auto-log-line"><time>${esc(l.at.slice(11, 19))}</time> <b>[${esc(l.actor)}]</b> <span>${esc(l.message)}</span></div>`
    ).join('') || '<p class="hint">暂无日志。</p>';
  }

  function connectStream(runId) {
    closeStream();
    currentRunId = runId;
    eventSource = new EventSource(`${apiBase}/api/auto/runs/${encodeURIComponent(runId)}/stream`);
    eventSource.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.state) render(msg.state);
      } catch {}
    };
  }

  async function refreshRunsList() {
    try {
      const res = await fetch(`${apiBase}/api/auto/runs`);
      if (!res.ok) return;
      const { runs = [] } = await res.json();
      runSelect.innerHTML = '<option value="">选择历史或进行中的运行…</option>' +
        runs.map(r => `<option value="${esc(r.runId)}" ${r.runId === currentRunId ? 'selected' : ''}>${esc(r.runId)} · ${esc(r.project || '未命名')} · ${esc(r.status)}</option>`).join('');
    } catch {}
  }

  fileInput?.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    specInput.value = await f.text();
  });

  runSelect?.addEventListener('change', async () => {
    const id = runSelect.value;
    if (!id) return;
    const res = await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(id)}`);
    if (res.ok) {
      const data = await res.json();
      render(data);
      connectStream(id);
    }
  });

  startBtn?.addEventListener('click', async () => {
    const specText = specInput.value.trim();
    if (specText.length < 20) {
      statusBanner.textContent = '请先粘贴或导入完整的设计规格（不少于 20 字）。';
      return;
    }
    startBtn.disabled = true;
    try {
      const res = await fetch(`${apiBase}/api/auto/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          specText,
          apiKey: getApiKey() || undefined,
          manualDebug: Boolean(manualDebugInput?.checked),
          limits: {
            globalBudgetFen: Math.max(100, Math.round(Number(globalBudgetInput?.value || 15) * 100)),
            roundMaxCalls: Math.max(4, Number(roundCallsInput?.value || 12)),
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '启动全自动运行失败');
      render(data);
      connectStream(data.runId);
      await refreshRunsList();
    } catch (err) {
      statusBanner.textContent = '启动失败：' + err.message;
    } finally {
      startBtn.disabled = false;
    }
  });

  pauseBtn?.addEventListener('click', async () => {
    if (!currentRunId) return;
    await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(currentRunId)}/pause`, { method: 'POST' });
  });
  resumeBtn?.addEventListener('click', async () => {
    if (!currentRunId) return;
    await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(currentRunId)}/resume`, { method: 'POST' });
  });
  abortBtn?.addEventListener('click', async () => {
    if (!currentRunId) return;
    await fetch(`${apiBase}/api/auto/runs/${encodeURIComponent(currentRunId)}/abort`, { method: 'POST' });
  });

  render(null);
  return { refresh: refreshRunsList, closeStream };
}
