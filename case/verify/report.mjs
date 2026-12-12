import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DEFECT_PATCHES } from '../demo-defects/registry.mjs';

function toPosixRel(value) {
  if (!value || typeof value !== 'string') return '';
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function mdCell(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\r\n', ' ')
    .replaceAll('\n', ' ')
    .trim();
}

function mdLink(relPath, label) {
  const posix = toPosixRel(relPath);
  if (!posix) return '';
  const text = label ?? posix.split('/').pop() ?? posix;
  return `[${mdCell(text)}](${encodeURI(posix)})`;
}

function hrefRel(relPath) {
  const posix = toPosixRel(relPath);
  return encodeURI(posix);
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function normalizeDigests(fileDigests) {
  if (Array.isArray(fileDigests)) {
    return fileDigests.map(item => ({
      path: toPosixRel(item.path),
      sha256: item.sha256 ?? '',
      bytes: item.bytes ?? null,
    }));
  }
  if (fileDigests && typeof fileDigests === 'object') {
    return Object.entries(fileDigests).map(([path, info]) => ({
      path: toPosixRel(path),
      sha256: typeof info === 'string' ? info : (info?.sha256 ?? ''),
      bytes: typeof info === 'object' ? (info?.bytes ?? null) : null,
    }));
  }
  return [];
}

function normalizeRun(run) {
  const artifacts = run.artifacts ?? {};
  const normalizeList = list => (Array.isArray(list) ? list.map(toPosixRel).filter(Boolean) : []);
  const traceability = (Array.isArray(run.traceability) ? run.traceability : []).map(item => ({
    ...item,
    requirements: Array.isArray(item.requirements) ? item.requirements : [],
    references: Array.isArray(item.references) ? item.references : [],
    modules: Array.isArray(item.modules) ? item.modules : [],
    tasks: Array.isArray(item.tasks) ? item.tasks : [],
    evidencePaths: normalizeList(item.evidencePaths),
  }));
  const visualTelemetry = (Array.isArray(run.visualTelemetry) ? run.visualTelemetry : []).map(item => ({
    ...item,
    screenshotRef: toPosixRel(item.screenshotRef),
  }));
  const patches = (Array.isArray(run.patches) ? run.patches : []).map(patch => {
    const fallback = (DEFECT_PATCHES[run.mode] ?? []).find(p => p.relativePath === patch.relativePath);
    return {
      ...patch,
      relativePath: toPosixRel(patch.relativePath),
      expectedSnippet: patch.expectedSnippet ?? fallback?.expectedSnippet ?? '',
      patchedSnippet: patch.patchedSnippet ?? fallback?.patchedSnippet ?? '',
      fault: patch.fault ?? fallback?.fault ?? null,
      description: patch.description ?? fallback?.description ?? '',
    };
  });
  return {
    ...run,
    patches,
    fileDigests: normalizeDigests(run.fileDigests),
    traceability,
    visualTelemetry,
    artifacts: {
      ...artifacts,
      apiLog: toPosixRel(artifacts.apiLog),
      browserLog: toPosixRel(artifacts.browserLog),
      screenshots: normalizeList(artifacts.screenshots),
      downloads: normalizeList(artifacts.downloads),
    },
  };
}

function normalizeSummary(summary, runDir) {
  const runs = (Array.isArray(summary?.runs) ? summary.runs : []).map(normalizeRun);
  return {
    ...summary,
    specId: summary?.specId ?? 'SPEC-CAMPUS',
    specVersion: summary?.specVersion ?? 'v1.0',
    contractVersion: summary?.contractVersion ?? 'quota.v2',
    runId: summary?.runId ?? basename(runDir),
    demoVerdict: summary?.demoVerdict ?? 'failed',
    demoVerdictReasons: Array.isArray(summary?.demoVerdictReasons) ? summary.demoVerdictReasons : [],
    missingItems: Array.isArray(summary?.missingItems) ? summary.missingItems : [],
    logPath: toPosixRel(summary?.logPath),
    runs,
  };
}

function faultLabel(fault) {
  if (!fault) return '—';
  const parts = [];
  if (fault.task) parts.push(fault.task);
  if (fault.file) parts.push(fault.file);
  if (fault.symbol) parts.push(fault.symbol);
  if (fault.selector) parts.push(fault.selector);
  return parts.join(' · ') || '—';
}

function verdictText(verdict) {
  if (verdict === 'passed') return '通过 (passed)';
  if (verdict === 'failed') return '失败 (failed)';
  if (verdict === 'not_run') return '未执行 (not_run)';
  return String(verdict ?? 'unknown');
}

function verdictBadgeClass(verdict) {
  if (verdict === 'passed') return 'green';
  if (verdict === 'failed') return 'red';
  return 'amber';
}

function cleanupOk(cleanup) {
  if (!cleanup) return false;
  if (typeof cleanup.allCleaned === 'boolean') return cleanup.allCleaned;
  if (typeof cleanup.ok === 'boolean') return cleanup.ok;
  return Boolean(cleanup.workspaceRemoved && cleanup.browserProfileRemoved !== false);
}

function countTraceability(traceability) {
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  for (const row of traceability) {
    if (row.verdict === 'passed') passed += 1;
    else if (row.verdict === 'failed') failed += 1;
    else notRun += 1;
  }
  return { passed, failed, notRun, total: traceability.length };
}

function renderEvidenceMarkdown(report) {
  const lines = [];
  lines.push(`# 4 号独立测试与视觉审查证据索引（${report.runId}）`, '');
  lines.push(`- **规格基线**：\`${report.specId}\` \`${report.specVersion}\``);
  lines.push(`- **实测名额契约**：\`${report.contractVersion}\`（规格保留 \`quota.v1\` 描述；v2 字段兼容单列核对，不改写 AC-01 语义）`);
  lines.push(`- **整轮演示复现判定**：**${report.demoVerdict}**`);
  lines.push(`- **执行模式**：\`${report.modeRequested ?? report.runs.map(r => r.mode).join(', ')}\``);
  lines.push(`- **基线提交号**：\`${report.gitCommit ?? 'unavailable (not a git repo)'}\``);
  lines.push(`- **浏览器**：${report.browser?.executable ? `\`${report.browser.version ?? 'unknown'}\` (${report.browser.label ?? ''}: \`${report.browser.executable}\`)` : '未就绪'}`);
  lines.push(`- **时间窗口**：${formatTime(report.startedAt)} → ${formatTime(report.finishedAt)}`);
  const artifactRefs = [
    mdLink('verification-report.json', 'verification-report.json'),
    mdLink('report.html', 'report.html'),
    ...(report.logPath ? [mdLink(report.logPath, '运行/故障日志')] : []),
  ];
  lines.push(`- **核心产物**：${artifactRefs.join(' · ')}`);
  if (report.demoVerdictReasons.length) {
    lines.push(`- **整轮判定说明**：`);
    for (const reason of report.demoVerdictReasons) {
      const singleLine = String(reason).replace(/\r?\n+/g, ' ').trim();
      lines.push(`  - ${singleLine}`);
    }
  }
  lines.push('');

  if (report.contractCompatibility) {
    const compat = report.contractCompatibility;
    lines.push('## 契约版本与 v2 字段兼容说明', '');
    lines.push(`- 规格描述契约：\`${compat.specContract ?? 'quota.v1'}\``);
    lines.push(`- 实测运行契约：\`${compat.observedContract ?? report.contractVersion}\``);
    if (Array.isArray(compat.details) && compat.details.length) {
      for (const item of compat.details) lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (report.error || report.missingItems.length) {
    lines.push('## 故障与缺项说明', '');
    if (report.error) {
      lines.push(`- **错误代码**：\`${report.error.code ?? 'E_VERIFY_FAILED'}\``);
      lines.push(`- **错误信息**：`);
      lines.push('```text');
      lines.push(String(report.error.message ?? '未知错误'));
      lines.push('```');
      const probed = report.error.probed ?? report.browser?.probed;
      if (Array.isArray(probed) && probed.length) {
        lines.push('', '| 来源 | 探测路径 | 是否存在 |');
        lines.push('| --- | --- | --- |');
        for (const p of probed) {
          lines.push(`| ${mdCell(p.label)} | \`${mdCell(p.path)}\` | ${p.exists ? '是' : '否'} |`);
        }
      }
      lines.push('');
    }
    if (report.missingItems.length) {
      lines.push('### 缺项清单', '');
      for (const item of report.missingItems) lines.push(`- ${item}`);
      lines.push('');
    }
  }

  lines.push('## 模式执行总览', '');
  if (!report.runs.length) {
    lines.push('本轮未能执行任何测试模式，请核对上方故障与探测路径信息。', '');
  } else {
    lines.push('| 模式 | 说明 | 产品判定 | 预期签名核对 | v2 兼容 | 用例统计 (通过/失败/未测) | 环境清理 | 产物链接 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const run of report.runs) {
      const counts = countTraceability(run.traceability);
      const sigOk = run.expectedSignatureMatch ? (run.expectedSignatureMatch.ok ? '匹配' : `不匹配：${(run.expectedSignatureMatch.reasons ?? []).join('；')}`) : '—';
      const v2Text = run.v2Compatibility ? (run.v2Compatibility.passed ? '通过' : '失败') : '—';
      const cleanText = cleanupOk(run.cleanup) ? '已清理' : '清理异常';
      const links = [
        run.artifacts.apiLog ? mdLink(run.artifacts.apiLog, 'API 日志') : '',
        run.artifacts.browserLog ? mdLink(run.artifacts.browserLog, '浏览器日志') : '',
        ...run.artifacts.downloads.map(d => mdLink(d)),
      ].filter(Boolean).join('、') || '—';
      lines.push(`| \`${run.mode}\` | ${mdCell(run.modeDescription ?? run.mode)} | **${run.productVerdict}** | ${mdCell(sigOk)} | ${v2Text} | ${counts.passed} / ${counts.failed} / ${counts.notRun} | ${cleanText} | ${links} |`);
    }
    lines.push('');
  }

  for (const run of report.runs) {
    lines.push(`## 模式：\`${run.mode}\`（${run.modeDescription ?? run.mode}）`, '');
    lines.push(`- **产品判定**：\`${run.productVerdict}\``);
    if (run.expectedSignatureMatch) {
      const sig = run.expectedSignatureMatch;
      lines.push(`- **预期缺陷签名**：${sig.ok ? '匹配' : '不匹配'}${sig.reasons?.length ? `（${sig.reasons.join('；')}）` : ''}`);
    }
    if (run.v2Compatibility) {
      lines.push(`- **v2 兼容检查**：${run.v2Compatibility.passed ? '通过' : '失败'}${Array.isArray(run.v2Compatibility.checks) ? `（${run.v2Compatibility.checks.map(c => `${c.name ?? c.id}:${c.passed ? '✓' : '✗'}`).join('，')}）` : ''}`);
    }
    lines.push('');

    lines.push('### 补丁与基线摘要', '');
    if (!run.patches.length) {
      lines.push('- 本模式未应用任何缺陷补丁（纯净基线 `case/app/` 副本）。', '');
    } else {
      for (const patch of run.patches) {
        lines.push(`- **目标文件**：\`${patch.relativePath}\` | **责任定位**：\`${faultLabel(patch.fault)}\` | **说明**：${patch.description}`);
        lines.push(`  - 文件摘要：\`${patch.baselineFileSha256 ?? ''}\` → \`${patch.patchedFileSha256 ?? ''}\``);
        if (patch.expectedSnippet || patch.patchedSnippet) {
          lines.push('```diff');
          for (const l of String(patch.expectedSnippet).split(/\r?\n/)) lines.push(`- ${l}`);
          for (const l of String(patch.patchedSnippet).split(/\r?\n/)) lines.push(`+ ${l}`);
          lines.push('```');
        }
      }
      lines.push('');
    }

    if (run.fileDigests.length) {
      lines.push(`- **被测文件摘要**（共 ${run.fileDigests.length} 个文件）：` +
        run.fileDigests.slice(0, 6).map(d => `\`${d.path}\` (${d.sha256.slice(0, 18)}…)`).join('、') +
        (run.fileDigests.length > 6 ? ' 等（完整摘要见 `verification-report.json`）' : ''), '');
    }

    lines.push('### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）', '');
    lines.push('| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const row of run.traceability) {
      const refs = [...row.requirements, ...row.references].join('、') || '—';
      const modTask = [...row.modules, ...row.tasks].join(' / ') || '—';
      const faultParts = [];
      if (row.symptom) faultParts.push(`症状：${row.symptom}`);
      if (row.fault) faultParts.push(`责任：${faultLabel(row.fault)}`);
      if (row.rootCause) faultParts.push(`根因：${row.rootCause}`);
      if (row.blockedBy) faultParts.push(`依赖阻断：${row.blockedBy}`);
      const evLinks = row.evidencePaths.length
        ? row.evidencePaths.map(p => mdLink(p)).join('、')
        : '—';
      lines.push(`| \`${row.tcId}\` ${mdCell(row.title ?? '')} | ${mdCell(refs)} | ${mdCell(modTask)} | ${mdCell(row.operation ?? row.action ?? '—')} | ${mdCell(row.expected ?? '—')} | ${mdCell(row.actual ?? '—')} | **${row.verdict}** | ${mdCell(faultParts.join('；') || '—')} | ${evLinks} |`);
    }
    lines.push('');

    const failedRows = run.traceability.filter(r => r.verdict === 'failed');
    if (failedRows.length) {
      lines.push('### 失败用例故障详情', '');
      for (const row of failedRows) {
        lines.push(`- **${row.tcId}**（${[...row.requirements, ...row.references].join(' / ')}）`);
        lines.push(`  - 症状：${row.symptom || row.actual}`);
        lines.push(`  - 责任位置：\`${faultLabel(row.fault)}\``);
        if (row.rootCause) lines.push(`  - 根因：${row.rootCause}`);
        if (row.blockedBy) lines.push(`  - 下游依赖说明：${row.blockedBy}`);
        if (row.evidencePaths.length) lines.push(`  - 直接证据：${row.evidencePaths.map(p => mdLink(p)).join('、')}`);
      }
      lines.push('');
    }

    lines.push('### 视觉遥测（Visual Telemetry · 供人工结合截图复核）', '');
    if (!run.visualTelemetry.length) {
      lines.push('本模式未采集视觉遥测（可能因浏览器未就绪）。', '');
    } else {
      lines.push('| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      for (const vt of run.visualTelemetry) {
        const contrast = vt.contrastRatio === null || vt.contrastRatio === undefined ? 'null' : String(vt.contrastRatio);
        const note = vt.contrastReason ?? vt.contrastNote ?? vt.note ?? '—';
        const shot = vt.screenshotRef ? mdLink(vt.screenshotRef) : '—';
        lines.push(`| ${mdCell(vt.viewport)} | ${mdCell(vt.page ?? '—')} | \`${mdCell(vt.selector)}\` | ${vt.fontSizePx ?? '—'} | ${contrast} | ${mdCell(note)} | ${shot} |`);
      }
      lines.push('', '> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。', '');
    }

    lines.push('### Router 模块验收映射（`deriveRouterAcceptance`）', '');
    const modulesMap = run.routerAcceptance?.modules ?? {};
    const incompleteMap = run.routerAcceptance?.incomplete ?? {};
    for (const [modId, entries] of Object.entries(modulesMap)) {
      lines.push(`#### 模块 ${modId}（可导入）`, '');
      lines.push('| 规格原文 (criterion) | 结论 | 证据引用 |');
      lines.push('| --- | --- | --- |');
      for (const entry of entries) {
        lines.push(`| ${mdCell(entry.criterion)} | **${entry.result}** | ${mdCell(entry.evidence)} |`);
      }
      lines.push('');
    }
    for (const [modId, reason] of Object.entries(incompleteMap)) {
      lines.push(`- **模块 ${modId}（暂缓生成）**：${reason}`);
    }
    if (Object.keys(incompleteMap).length) lines.push('');

    lines.push('### 清理状态与产物清单', '');
    const cl = run.cleanup ?? {};
    lines.push(`- 临时工作区已清理：${cl.workspaceRemoved ? '是' : '否'} | 浏览器进程退出确认：${cl.browserTerminationConfirmed ? '是' : '否'} | 临时配置目录清理：${cl.browserProfileRemoved ? '是' : '否'} | 临时下载目录清理：${cl.tempDownloadsRemoved ? '是' : '否'}`);
    if (Array.isArray(cl.errors) && cl.errors.length) {
      lines.push(`- 清理异常：${cl.errors.join('；')}`);
    }
    const modeArtifacts = [
      ...(run.artifacts.apiLog ? [mdLink(run.artifacts.apiLog, 'API 日志')] : []),
      ...(run.artifacts.browserLog ? [mdLink(run.artifacts.browserLog, '浏览器日志')] : []),
      ...run.artifacts.downloads.map(d => mdLink(d, `下载文件: ${d.split('/').pop()}`)),
      ...run.artifacts.screenshots.map(s => mdLink(s, `截图: ${s.split('/').pop()}`)),
    ];
    lines.push(`- 归档文件：${modeArtifacts.length ? modeArtifacts.join('、') : '无'}`, '');
  }

  return lines.join('\n');
}

function renderDiffHtml(patch) {
  const before = String(patch.expectedSnippet ?? '');
  const after = String(patch.patchedSnippet ?? '');
  if (!before && !after) return '';
  const delLines = before.split(/\r?\n/).map(line => `<span class="diff-del">- ${esc(line)}</span>`);
  const addLines = after.split(/\r?\n/).map(line => `<span class="diff-add">+ ${esc(line)}</span>`);
  return `<pre class="diff">${delLines.join('')}${addLines.join('')}</pre>`;
}

function renderFailedSpotlight(report) {
  const failedItems = [];
  for (const run of report.runs) {
    for (const row of run.traceability) {
      if (row.verdict === 'failed') {
        failedItems.push({ run, row });
      }
    }
  }
  if (!failedItems.length && !report.error) {
    return `<section id="failures" class="section">
      <h2>失败用例与责任定位速览</h2>
      <p class="muted">本次执行的全部模式均未产生失败用例。</p>
    </section>`;
  }

  const cards = failedItems.map(({ run, row }) => {
    const patches = run.patches ?? [];
    const matchedPatch = patches.find(p => p.relativePath === row.fault?.file) ?? patches[0];
    const shots = row.evidencePaths.filter(p => /\.(png|jpe?g|webp)$/i.test(p));
    const otherEvidence = row.evidencePaths.filter(p => !/\.(png|jpe?g|webp)$/i.test(p));
    return `<article class="fail-card">
      <header class="fail-head">
        <div>
          <span class="badge blue">${esc(run.mode)}</span>
          <span class="badge red">${esc(row.tcId)}</span>
          ${[...row.requirements, ...row.references].map(r => `<span class="badge">${esc(r)}</span>`).join('')}
        </div>
        <span class="fault-chip">责任定位：<code>${esc(faultLabel(row.fault))}</code></span>
      </header>
      <h3>${esc(row.title ?? row.tcId)}</h3>
      <div class="fail-grid">
        <div>
          <p><strong>症状：</strong>${esc(row.symptom || row.actual)}</p>
          <p><strong>期望：</strong>${esc(row.expected ?? '—')}</p>
          <p><strong>实测：</strong>${esc(row.actual ?? '—')}</p>
          ${row.rootCause ? `<p><strong>根因：</strong>${esc(row.rootCause)}</p>` : ''}
          ${row.blockedBy ? `<p class="warn-note"><strong>下游依赖说明：</strong>${esc(row.blockedBy)}</p>` : ''}
          ${matchedPatch ? `<div class="patch-box"><p class="muted">最小缺陷补丁（${esc(matchedPatch.relativePath)}）</p>${renderDiffHtml(matchedPatch)}</div>` : ''}
          <div class="links">
            ${otherEvidence.map(p => `<a href="${hrefRel(p)}" target="_blank">${esc(p.split('/').pop())}</a>`).join('')}
            <a href="#mode-${esc(run.mode)}">跳转到 ${esc(run.mode)} 完整追溯</a>
          </div>
        </div>
        <div class="fail-shots">
          ${shots.length ? shots.map(s => `<figure class="shot-mini">
            <img src="${hrefRel(s)}" alt="${esc(s)}" class="zoomable" data-zoom-src="${hrefRel(s)}" data-zoom-caption="${esc(`${run.mode} · ${row.tcId} · ${s.split('/').pop()}`)}">
            <figcaption><a href="${hrefRel(s)}" target="_blank">${esc(s.split('/').pop())}</a></figcaption>
          </figure>`).join('') : '<p class="muted">本失败项为接口/状态断言，完整请求与响应日志见左侧链接。</p>'}
        </div>
      </div>
    </article>`;
  }).join('');

  return `<section id="failures" class="section">
    <h2>失败用例与责任定位速览</h2>
    <p class="lead">按失败用例直接展开症状、责任代码位置（任务 / 文件 / 函数或选择器）、根因与对应截图/日志，便于 5 号直接复核。</p>
    <div class="fail-list">${cards || '<p class="muted">存在运行前环境故障，详见上方错误诊断卡片。</p>'}</div>
  </section>`;
}

function renderModeSection(run) {
  const counts = countTraceability(run.traceability);
  const sig = run.expectedSignatureMatch;
  const sigBadge = sig
    ? `<span class="badge ${sig.ok ? 'green' : 'red'}">${sig.ok ? '预期签名匹配' : '预期签名不匹配'}</span>`
    : '';
  const clean = run.cleanup ?? {};
  const cleanOk = cleanupOk(clean);

  const patchHtml = !run.patches.length
    ? '<p class="muted">纯净基线副本（未打补丁）。</p>'
    : run.patches.map(p => `<div class="patch-item">
        <div class="patch-meta">
          <span><strong>目标文件：</strong><code>${esc(p.relativePath)}</code></span>
          <span><strong>责任位置：</strong><code>${esc(faultLabel(p.fault))}</code></span>
          <span><strong>SHA-256：</strong><code>${esc((p.baselineFileSha256 ?? '').slice(0, 20))}…</code> → <code>${esc((p.patchedFileSha256 ?? '').slice(0, 20))}…</code></span>
        </div>
        <p>${esc(p.description)}</p>
        ${renderDiffHtml(p)}
      </div>`).join('');

  const traceRows = run.traceability.map(row => {
    const refs = [...row.requirements, ...row.references].join('、') || '—';
    const modTask = [...row.modules, ...row.tasks].join(' / ') || '—';
    const evLinks = row.evidencePaths.length
      ? row.evidencePaths.map(p => `<a href="${hrefRel(p)}" target="_blank">${esc(p.split('/').pop())}</a>`).join('<br>')
      : '—';
    const faultNotes = [
      row.symptom ? `<div><strong>症状：</strong>${esc(row.symptom)}</div>` : '',
      row.fault ? `<div><strong>责任：</strong><code>${esc(faultLabel(row.fault))}</code></div>` : '',
      row.rootCause ? `<div><strong>根因：</strong>${esc(row.rootCause)}</div>` : '',
      row.blockedBy ? `<div class="muted"><strong>阻断：</strong>${esc(row.blockedBy)}</div>` : '',
    ].filter(Boolean).join('') || '—';
    return `<tr class="row-${esc(row.verdict)}">
      <td><code>${esc(row.tcId)}</code><div class="muted small">${esc(row.title ?? '')}</div></td>
      <td>${esc(refs)}</td>
      <td>${esc(modTask)}</td>
      <td><div>${esc(row.operation ?? row.action ?? '—')}</div><div class="muted small">期望：${esc(row.expected ?? '—')}</div></td>
      <td>${esc(row.actual ?? '—')}</td>
      <td><span class="badge ${verdictBadgeClass(row.verdict)}">${esc(row.verdict)}</span></td>
      <td>${faultNotes}</td>
      <td class="ev-cell">${evLinks}</td>
    </tr>`;
  }).join('');

  const shots = run.artifacts.screenshots ?? [];
  const shotGallery = shots.length
    ? `<div class="shot-grid">${shots.map(s => `<figure class="shot-card">
        <img src="${hrefRel(s)}" alt="${esc(s)}" class="zoomable" data-zoom-src="${hrefRel(s)}" data-zoom-caption="${esc(`${run.mode} · ${s.split('/').pop()}`)}">
        <figcaption>
          <code>${esc(s.split('/').pop())}</code>
          <a href="${hrefRel(s)}" target="_blank">打开原图</a>
        </figcaption>
      </figure>`).join('')}</div>`
    : '<p class="muted">本模式未产出截图。</p>';

  const vtRows = run.visualTelemetry.map(vt => `<tr>
    <td>${esc(vt.viewport)}</td>
    <td>${esc(vt.page ?? '—')}</td>
    <td><code>${esc(vt.selector)}</code></td>
    <td>${esc(vt.fontSizePx ?? '—')}</td>
    <td>${vt.contrastRatio === null || vt.contrastRatio === undefined ? '<span class="badge amber">null</span>' : esc(String(vt.contrastRatio))}</td>
    <td>${esc(vt.contrastReason ?? vt.contrastNote ?? vt.note ?? '—')}</td>
    <td>${vt.screenshotRef ? `<a href="${hrefRel(vt.screenshotRef)}" target="_blank">${esc(vt.screenshotRef.split('/').pop())}</a>` : '—'}</td>
  </tr>`).join('');

  const modCards = Object.entries(run.routerAcceptance?.modules ?? {}).map(([modId, entries]) => `
    <div class="router-card">
      <h4>模块 ${esc(modId)} · Router acceptance[]</h4>
      <table class="data">
        <thead><tr><th>规格原文 (criterion)</th><th>结论</th><th>证据</th></tr></thead>
        <tbody>${entries.map(e => `<tr>
          <td>${esc(e.criterion)}</td>
          <td><span class="badge ${verdictBadgeClass(e.result)}">${esc(e.result)}</span></td>
          <td class="small">${esc(e.evidence)}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>`).join('');

  const incompleteCards = Object.entries(run.routerAcceptance?.incomplete ?? {}).map(([modId, reason]) => `
    <div class="callout warn"><strong>模块 ${esc(modId)} 暂缓生成可导入映射：</strong>${esc(reason)}</div>`).join('');

  const digestsHtml = run.fileDigests.length
    ? `<details class="nested"><summary>展开被测文件 SHA-256 摘要（${run.fileDigests.length} 个文件）</summary>
        <table class="data"><thead><tr><th>文件</th><th>字节</th><th>SHA-256</th></tr></thead>
        <tbody>${run.fileDigests.map(d => `<tr><td><code>${esc(d.path)}</code></td><td>${d.bytes ?? '—'}</td><td class="hash">${esc(d.sha256)}</td></tr>`).join('')}</tbody></table>
      </details>`
    : '';

  return `<section id="mode-${esc(run.mode)}" class="section mode-section">
    <header class="mode-head">
      <div>
        <p class="eyebrow">被测模式 · ${esc(run.mode)}</p>
        <h2>${esc(run.modeDescription ?? run.mode)}</h2>
      </div>
      <div class="badges">
        <span class="badge ${verdictBadgeClass(run.productVerdict)}">产品判定：${esc(run.productVerdict)}</span>
        ${sigBadge}
        <span class="badge blue">通过 ${counts.passed}/${counts.total}</span>
        <span class="badge ${cleanOk ? 'green-soft' : 'red'}">${cleanOk ? '环境已清理' : '清理异常'}</span>
      </div>
    </header>
    ${sig && !sig.ok && sig.reasons?.length ? `<div class="callout bad"><strong>签名校验未通过：</strong>${esc(sig.reasons.join('；'))}</div>` : ''}
    ${run.v2Compatibility ? `<div class="compat-strip"><strong>quota.v2 兼容检查：</strong>${run.v2Compatibility.passed ? '通过' : '失败'}${
      Array.isArray(run.v2Compatibility.checks) ? ` — ${run.v2Compatibility.checks.map(c => `${esc(c.name ?? c.id)}(${c.passed ? '✓' : '✗'})`).join('，')}` : ''
    }</div>` : ''}

    <h3>1. 基线补丁与文件摘要</h3>
    ${patchHtml}
    ${digestsHtml}

    <h3>2. 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）</h3>
    <div class="table-wrap">
      <table class="data trace-table">
        <thead><tr><th>固定用例</th><th>AC / BND / PG</th><th>模块 / 任务</th><th>操作与期望</th><th>实测</th><th>判定</th><th>症状 / 责任 / 根因</th><th>证据</th></tr></thead>
        <tbody>${traceRows}</tbody>
      </table>
    </div>

    <h3>3. 双视口截图与视觉遥测</h3>
    ${shotGallery}
    ${run.visualTelemetry.length ? `<div class="table-wrap">
      <table class="data"><thead><tr><th>视口</th><th>页面</th><th>控件选择器</th><th>字号 (px)</th><th>估算对比度</th><th>说明 / 无法合成原因</th><th>截图</th></tr></thead>
      <tbody>${vtRows}</tbody></table>
    </div><p class="note">对比度估算与边缘单点失配仅供参考，留待人工结合上方原图与标注图复核，不直接判通过/失败。</p>` : ''}

    <h3>4. Router 模块验收映射</h3>
    <div class="router-grid">${modCards || '<p class="muted">本模式暂无完整模块映射。</p>'}</div>
    ${incompleteCards}

    <h3>5. 日志、下载产物与环境清理</h3>
    <div class="links">
      ${run.artifacts.apiLog ? `<a href="${hrefRel(run.artifacts.apiLog)}" target="_blank">API 请求响应日志 (${esc(run.artifacts.apiLog.split('/').pop())})</a>` : ''}
      ${run.artifacts.browserLog ? `<a href="${hrefRel(run.artifacts.browserLog)}" target="_blank">浏览器事件日志 (${esc(run.artifacts.browserLog.split('/').pop())})</a>` : ''}
      ${run.artifacts.downloads.map(d => `<a href="${hrefRel(d)}" target="_blank">导出 CSV (${esc(d.split('/').pop())})</a>`).join('')}
    </div>
    <ul class="cleanup-list">
      <li>临时副本清理（workspaceRemoved）：<strong>${clean.workspaceRemoved ? '是' : '否'}</strong></li>
      <li>浏览器退出确认（browserTerminationConfirmed）：<strong>${clean.browserTerminationConfirmed ? '是' : '否'}</strong></li>
      <li>临时用户目录清理（browserProfileRemoved）：<strong>${clean.browserProfileRemoved ? '是' : '否'}</strong></li>
      <li>下载暂存目录清理（tempDownloadsRemoved）：<strong>${clean.tempDownloadsRemoved ? '是' : '否'}</strong></li>
    </ul>
    ${Array.isArray(clean.errors) && clean.errors.length ? `<div class="callout bad">${esc(clean.errors.join('；'))}</div>` : ''}
  </section>`;
}

function renderReportHtml(report) {
  const totalCounts = report.runs.reduce(
    (acc, run) => {
      const c = countTraceability(run.traceability);
      acc.passed += c.passed;
      acc.failed += c.failed;
      acc.notRun += c.notRun;
      acc.total += c.total;
      return acc;
    },
    { passed: 0, failed: 0, notRun: 0, total: 0 },
  );
  const allClean = report.runs.length > 0 && report.runs.every(r => cleanupOk(r.cleanup));
  const errorBox = report.error ? `<div class="callout bad">
    <strong>运行故障：${esc(report.error.code ?? 'E_VERIFY_FAILED')}</strong>
    <pre class="code">${esc(report.error.message)}</pre>
    ${Array.isArray(report.error.probed ?? report.browser?.probed) ? `<table class="data">
      <thead><tr><th>候选来源</th><th>探测路径</th><th>状态</th></tr></thead>
      <tbody>${(report.error.probed ?? report.browser?.probed).map(p => `<tr><td>${esc(p.label)}</td><td><code>${esc(p.path)}</code></td><td>${p.exists ? '存在' : '未找到'}</td></tr>`).join('')}</tbody>
    </table>` : ''}
    ${report.logPath ? `<p class="links"><a href="${hrefRel(report.logPath)}" target="_blank">打开故障日志 (${esc(report.logPath)})</a></p>` : ''}
  </div>` : '';

  const missingBox = report.missingItems.length ? `<div class="callout warn">
    <strong>本次运行缺项：</strong>
    <ul>${report.missingItems.map(m => `<li>${esc(m)}</li>`).join('')}</ul>
  </div>` : '';

  const overviewRows = report.runs.map(run => {
    const c = countTraceability(run.traceability);
    const sig = run.expectedSignatureMatch;
    return `<tr>
      <td><a href="#mode-${esc(run.mode)}"><code>${esc(run.mode)}</code></a></td>
      <td>${esc(run.modeDescription ?? run.mode)}</td>
      <td><span class="badge ${verdictBadgeClass(run.productVerdict)}">${esc(run.productVerdict)}</span></td>
      <td>${sig ? `<span class="badge ${sig.ok ? 'green' : 'red'}">${sig.ok ? '匹配' : '不匹配'}</span>` : '—'}</td>
      <td>${run.v2Compatibility ? (run.v2Compatibility.passed ? '通过' : '失败') : '—'}</td>
      <td>${c.passed} 通过 / ${c.failed} 失败 / ${c.notRun} 未测</td>
      <td><span class="badge ${cleanupOk(run.cleanup) ? 'green-soft' : 'red'}">${cleanupOk(run.cleanup) ? '已清理' : '异常'}</span></td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>4 号独立验收报告 · ${esc(report.runId)}</title>
<style>
:root{--ink:#1c2430;--muted:#606d82;--line:#e3e8f0;--canvas:#f2f5fa;--blue:#2457d6;--blue-soft:#eaf0ff;--green:#0f7b52;--green-soft:#e6f6ee;--red:#b42318;--red-soft:#fdecea;--amber:#8a5a00;--amber-soft:#fff4d6;--mono:"Cascadia Code",Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas);color:var(--ink);font:14.5px/1.55 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
a{color:var(--blue);text-decoration:none}
a:hover{text-decoration:underline}
code{font-family:var(--mono);font-size:12px;background:#f4f6fb;padding:1px 5px;border-radius:5px}
.hero{background:linear-gradient(125deg,#0f203d,#1c3b73 55%,#2457d6);color:#fff;padding:30px 36px 26px}
.hero-inner{max-width:1320px;margin:0 auto}
.hero-top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap}
.tag{display:inline-block;padding:4px 10px;border:1px solid rgba(255,255,255,.35);border-radius:999px;font-size:12px}
.hero h1{margin:10px 0 6px;font-size:28px}
.hero p{margin:0;color:#d2dff7;max-width:860px}
.hero-verdict{padding:8px 16px;border-radius:999px;font-weight:700;font-size:14px;background:#fff;color:var(--ink)}
.hero-verdict.green{background:var(--green-soft);color:var(--green)}
.hero-verdict.red{background:var(--red-soft);color:var(--red)}
.hero-meta{display:flex;gap:16px;flex-wrap:wrap;margin-top:14px;font-size:12.5px;color:#dbe6fb}
.nav{position:sticky;top:0;z-index:10;background:rgba(255,255,255,.96);border-bottom:1px solid var(--line)}
.nav-inner{max-width:1320px;margin:0 auto;padding:9px 36px;display:flex;gap:16px;flex-wrap:wrap;align-items:center;font-size:13px}
.nav-inner a{color:#46536b;font-weight:600}
main{max-width:1320px;margin:0 auto;padding:24px 36px 60px}
.section{background:#fff;border:1px solid var(--line);border-radius:16px;padding:22px 24px;margin-bottom:22px;box-shadow:0 10px 28px rgba(24,41,77,.05)}
.section h2{margin:0 0 8px;font-size:20px}
.section h3{margin:20px 0 10px;font-size:15.5px}
.lead{margin:0 0 14px;color:var(--muted)}
.muted{color:var(--muted)}
.small{font-size:12px}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px}
.kpi{padding:14px 16px;border:1px solid var(--line);border-radius:12px;background:#fbfcff}
.kpi span{display:block;font-size:24px;font-weight:700;color:var(--blue)}
.kpi p{margin:3px 0 0;font-weight:600}
.kpi small{color:var(--muted);font-size:11.5px}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap;background:#eef2f8;color:#46536b}
.badge.blue{background:var(--blue-soft);color:var(--blue)}
.badge.green{background:var(--green-soft);color:var(--green)}
.badge.green-soft{background:#f2f8f5;color:var(--green)}
.badge.red{background:var(--red-soft);color:var(--red)}
.badge.amber{background:var(--amber-soft);color:var(--amber)}
.badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.callout{margin:12px 0;padding:12px 15px;border-radius:11px;background:var(--blue-soft);border:1px solid #cfdcff}
.callout.warn{background:var(--amber-soft);border-color:#f3d58a;color:#664200}
.callout.bad{background:var(--red-soft);border-color:#f2c1bd;color:#7a1c15}
.note{margin-top:10px;padding:10px 12px;border-left:3px solid var(--blue);background:#f7f9fe;color:var(--muted);font-size:12.5px}
.table-wrap{overflow-x:auto}
.data{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:12.5px;margin:8px 0}
.data th,.data td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.data thead th{background:#f7f9fd;color:var(--muted);font-size:11.8px}
.data tr:last-child td{border-bottom:none}
.trace-table tr.row-failed td{background:#fff8f7}
.ev-cell{white-space:nowrap}
.hash{font-family:var(--mono);font-size:11px;color:#5c697f;word-break:break-all}
.code{margin:8px 0 0;padding:10px 12px;border-radius:9px;background:#f7f9fc;border:1px solid var(--line);font-family:var(--mono);font-size:12px;white-space:pre-wrap;word-break:break-word}
.diff{margin:6px 0 10px;padding:10px 12px;border-radius:9px;background:#0f1b2d;color:#d8e2f2;font-family:var(--mono);font-size:11.8px;line-height:1.5;overflow-x:auto}
.diff span{display:block;white-space:pre}
.diff-add{color:#a6f2c4;background:rgba(35,134,54,.24)}
.diff-del{color:#ffb7b0;background:rgba(248,81,73,.2)}
.fail-list{display:grid;gap:14px}
.fail-card{border:1px solid #f2c1bd;background:#fffaf9;border-radius:13px;padding:15px 17px}
.fail-head{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}
.fail-card h3{margin:8px 0 10px;font-size:16px}
.fail-grid{display:grid;grid-template-columns:1.25fr 1fr;gap:14px;align-items:start}
.fail-grid p{margin:4px 0}
.warn-note{padding:6px 10px;border-radius:8px;background:var(--amber-soft);color:#664200;font-size:12.5px}
.fail-shots{display:grid;gap:10px}
.shot-mini,.shot-card{margin:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fcfdff}
.shot-mini img,.shot-card img{display:block;width:100%;height:auto;max-height:320px;object-fit:contain;background:#eef2f8;cursor:zoom-in}
.shot-mini figcaption,.shot-card figcaption{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:7px 10px;font-size:12px;border-top:1px solid var(--line)}
.shot-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px;margin:10px 0 14px}
.mode-head{display:flex;justify-content:space-between;gap:14px;align-items:flex-start;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:12px}
.eyebrow{margin:0;color:var(--muted);font-size:11.5px;letter-spacing:.08em;text-transform:uppercase}
.mode-head h2{margin:3px 0 0}
.compat-strip{margin:12px 0;padding:10px 12px;border-radius:9px;background:#f7f9fd;border:1px solid var(--line);font-size:13px}
.patch-item{padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#fbfcff;margin-bottom:10px}
.patch-meta{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;margin-bottom:6px}
details.nested{margin:10px 0;border:1px solid var(--line);border-radius:10px;overflow:hidden}
details.nested>summary{cursor:pointer;padding:8px 12px;background:#f7f9fd;color:var(--blue);font-weight:600;font-size:12.5px}
.router-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:12px}
.router-card{border:1px solid var(--line);border-radius:10px;padding:12px;background:#fcfdff}
.router-card h4{margin:0 0 8px}
.links{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:13px}
.cleanup-list{display:flex;gap:16px;flex-wrap:wrap;list-style:none;padding:0;margin:10px 0 0;font-size:12.5px;color:var(--muted)}
footer{max-width:1320px;margin:0 auto;padding:0 36px 36px;color:var(--muted);font-size:12px}
.lightbox{position:fixed;inset:0;z-index:99;background:rgba(12,20,35,.82);display:none;align-items:center;justify-content:center;padding:24px}
.lightbox.is-open{display:flex}
.lightbox-card{background:#fff;border-radius:14px;max-width:94vw;max-height:92vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.4)}
.lightbox-bar{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--line);font-size:13px}
.lightbox-body{overflow:auto;padding:12px;background:#eef2f8}
.lightbox-body img{display:block;max-width:100%;height:auto;margin:0 auto}
.lightbox-close{border:1px solid var(--line);background:#fff;border-radius:8px;padding:4px 10px;cursor:pointer}
@media (max-width:900px){
  .kpis,.fail-grid{grid-template-columns:1fr}
  .hero,main,.nav-inner,footer{padding-left:16px;padding-right:16px}
}
</style>
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <div class="hero-top">
      <div>
        <span class="tag">4 号独立测试与视觉审查 · 离线报告</span>
        <h1>校园活动报名 · 基线与最小缺陷对照验收</h1>
        <p>同一套黑盒 API 与无头浏览器探针在基线、名额边界缺陷版（D1-T1）、窄屏遮挡缺陷版（D2-T3）上的独立验收结果与可追溯证据。</p>
      </div>
      <span class="hero-verdict ${verdictBadgeClass(report.demoVerdict)}">整轮复现：${esc(report.demoVerdict.toUpperCase())}</span>
    </div>
    <div class="hero-meta">
      <span>Run ID：<strong>${esc(report.runId)}</strong></span>
      <span>规格：${esc(report.specId)} ${esc(report.specVersion)}</span>
      <span>实测契约：${esc(report.contractVersion)}</span>
      <span>基线提交：${esc(report.gitCommit ?? '无 Git 记录')}</span>
      <span>浏览器：${esc(report.browser?.version ?? (report.browser?.executable ? '已探测' : '未就绪'))}</span>
      <span>时间：${esc(formatTime(report.startedAt))}</span>
    </div>
  </div>
</header>

<nav class="nav"><div class="nav-inner">
  <a href="#overview">总览</a>
  <a href="#failures">失败定位</a>
  ${report.runs.map(r => `<a href="#mode-${esc(r.mode)}">${esc(r.mode)}</a>`).join('')}
  <a href="evidence.md" target="_blank">evidence.md</a>
  <a href="verification-report.json" target="_blank">verification-report.json</a>
</div></nav>

<main>
  <section id="overview" class="section">
    <h2>整轮执行总览</h2>
    <div class="kpis">
      <div class="kpi"><span>${report.runs.length}</span><p>已执行模式</p><small>${esc(report.modeRequested ?? 'all')}</small></div>
      <div class="kpi"><span>${esc(report.demoVerdict.toUpperCase())}</span><p>整轮复现判定</p><small>${esc(report.demoVerdictReasons[0] ?? '所有预期均已核对')}</small></div>
      <div class="kpi"><span>${totalCounts.passed}/${totalCounts.total}</span><p>固定用例通过数</p><small>失败 ${totalCounts.failed} · 未测 ${totalCounts.notRun}</small></div>
      <div class="kpi"><span>${allClean ? '已全清' : (report.runs.length ? '存在异常' : '未执行')}</span><p>工作区与浏览器清理</p><small>case/.work 与临时目录</small></div>
    </div>
    ${errorBox}
    ${missingBox}
    ${report.demoVerdictReasons.length ? `<div class="callout ${report.demoVerdict === 'passed' ? '' : 'bad'}"><strong>判定说明：</strong>${esc(report.demoVerdictReasons.join('；'))}</div>` : ''}
    ${report.contractCompatibility ? `<div class="compat-strip"><strong>规格与实测契约：</strong>规格文档保留 <code>${esc(report.contractCompatibility.specContract ?? 'quota.v1')}</code>，当前被测实现为 <code>${esc(report.contractCompatibility.observedContract ?? report.contractVersion)}</code>；v2 字段兼容检查单列，不改写 AC-01 页面语义。</div>` : ''}
    <div class="table-wrap">
      <table class="data">
        <thead><tr><th>模式</th><th>说明</th><th>产品判定</th><th>预期签名</th><th>v2 兼容</th><th>用例统计</th><th>环境清理</th></tr></thead>
        <tbody>${overviewRows || '<tr><td colspan="7" class="muted">无模式执行记录。</td></tr>'}</tbody>
      </table>
    </div>
  </section>

  ${renderFailedSpotlight(report)}

  ${report.runs.map(renderModeSection).join('')}
</main>

<footer>
  本报告全部链接均采用相对路径，整轮目录 <code>case/records/verification/${esc(report.runId)}/</code> 移动至任意路径或断网通过 <code>file:///</code> 打开均可正常查阅。
</footer>

<div id="lightbox" class="lightbox" role="dialog" aria-modal="true" aria-label="截图预览">
  <div class="lightbox-card">
    <div class="lightbox-bar">
      <strong id="lightbox-caption">截图预览</strong>
      <div class="badges">
        <a id="lightbox-raw" href="#" target="_blank">新标签打开原图</a>
        <button id="lightbox-close" class="lightbox-close" type="button">关闭 (Esc)</button>
      </div>
    </div>
    <div class="lightbox-body"><img id="lightbox-img" src="" alt=""></div>
  </div>
</div>

<script>
(() => {
  const modal = document.getElementById('lightbox');
  const modalImg = document.getElementById('lightbox-img');
  const modalCap = document.getElementById('lightbox-caption');
  const modalRaw = document.getElementById('lightbox-raw');
  const closeBtn = document.getElementById('lightbox-close');
  function close() {
    modal.classList.remove('is-open');
    modalImg.src = '';
  }
  document.addEventListener('click', event => {
    const img = event.target.closest('[data-zoom-src]');
    if (img) {
      const src = img.getAttribute('data-zoom-src');
      modalImg.src = src;
      modalRaw.href = src;
      modalCap.textContent = img.getAttribute('data-zoom-caption') || src;
      modal.classList.add('is-open');
      return;
    }
    if (event.target === modal || event.target === closeBtn) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && modal.classList.contains('is-open')) close();
  });
})();
</script>
</body>
</html>`;
}

export async function writeVerificationArtifacts(summary, runDir) {
  if (!runDir) throw new Error('writeVerificationArtifacts 需要有效的 runDir');
  await mkdir(runDir, { recursive: true });
  const report = normalizeSummary(summary, runDir);

  const reportJsonPath = join(runDir, 'verification-report.json');
  const evidenceMdPath = join(runDir, 'evidence.md');
  const reportHtmlPath = join(runDir, 'report.html');

  await writeFile(reportJsonPath, JSON.stringify(report, null, 2), 'utf8');
  await writeFile(evidenceMdPath, renderEvidenceMarkdown(report), 'utf8');
  await writeFile(reportHtmlPath, renderReportHtml(report), 'utf8');

  return {
    reportJsonPath,
    evidenceMdPath,
    reportHtmlPath,
  };
}
