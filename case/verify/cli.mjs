import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CASE_ROOT } from './spec-map.mjs';
import { runVerification } from './runner.mjs';
import { writeVerificationArtifacts } from './report.mjs';

const VALID_MODES = new Set(['all', 'baseline', 'defect-quota', 'defect-narrow']);

function usage() {
  return [
    '用法：node case/verify/cli.mjs [选项]',
    '',
    '选项：',
    '  --mode=all|baseline|defect-quota|defect-narrow   指定执行模式（默认 all）',
    '  --browser-path=<path>                            指定 Edge/Chrome 可执行文件绝对路径',
    '  --simulate-missing-browser                       模拟无头浏览器不可用，验证报错与日志产物',
    '  --run-id=<id>                                    自定义本轮运行编号',
    '  -h, --help                                       显示帮助信息',
  ].join('\n');
}

export function parseCliArgs(argv) {
  let mode = 'all';
  let browserPath;
  let simulateMissingBrowser = false;
  let runId;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--simulate-missing-browser') {
      simulateMissingBrowser = true;
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length).trim();
    } else if (arg === '--mode') {
      i += 1;
      if (i >= argv.length) throw new Error('--mode 缺少参数值');
      mode = argv[i].trim();
    } else if (arg.startsWith('--browser-path=')) {
      browserPath = arg.slice('--browser-path='.length).trim();
    } else if (arg === '--browser-path') {
      i += 1;
      if (i >= argv.length) throw new Error('--browser-path 缺少参数值');
      browserPath = argv[i].trim();
    } else if (arg.startsWith('--run-id=')) {
      runId = arg.slice('--run-id='.length).trim();
    } else if (arg === '--run-id') {
      i += 1;
      if (i >= argv.length) throw new Error('--run-id 缺少参数值');
      runId = argv[i].trim();
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  if (!VALID_MODES.has(mode)) {
    throw new Error(`无效的 --mode 值：${mode}（允许值：all | baseline | defect-quota | defect-narrow）`);
  }

  return { mode, browserPath, simulateMissingBrowser, runId, help };
}

function isCleanupClean(cleanup) {
  if (!cleanup) return false;
  if (typeof cleanup.allCleaned === 'boolean') return cleanup.allCleaned;
  if (typeof cleanup.ok === 'boolean') return cleanup.ok;
  return Boolean(cleanup.workspaceRemoved && cleanup.browserProfileRemoved !== false);
}

export function computeExitCode(mode, summary) {
  if (!summary || summary.error || summary.browser?.error) return 1;
  const runs = Array.isArray(summary.runs) ? summary.runs : [];
  if (!runs.length) return 1;
  if (runs.some(run => !isCleanupClean(run.cleanup))) return 1;
  if (runs.some(run => (run.traceability ?? []).some(row => row.verdict === 'not_run'))) return 1;

  if (mode === 'all') {
    return summary.demoVerdict === 'passed' ? 0 : 1;
  }
  if (mode === 'baseline') {
    const base = runs.find(r => r.mode === 'baseline');
    return base?.productVerdict === 'passed' && summary.demoVerdict === 'passed' ? 0 : 1;
  }
  // 单缺陷模式（defect-quota / defect-narrow）：被测产品未通过验收，CLI 必须返回非零退出码。
  const singleRun = runs.find(r => r.mode === mode);
  if (singleRun?.productVerdict !== 'passed') return 1;
  return summary.demoVerdict === 'passed' ? 0 : 1;
}

function printSummary(mode, summary, artifacts, absLogPath, exitCode) {
  console.log('');
  console.log(`=== 4 号独立验收结果 (${summary.runId}) ===`);
  console.log(`请求模式: ${mode}`);
  console.log(`规格基线: ${summary.specId ?? 'SPEC-CAMPUS'} ${summary.specVersion ?? 'v1.0'} | 实测契约: ${summary.contractVersion ?? 'quota.v2'}`);
  console.log(`整轮演示判定 (demoVerdict): ${summary.demoVerdict}`);
  if (Array.isArray(summary.demoVerdictReasons) && summary.demoVerdictReasons.length) {
    const compact = summary.demoVerdictReasons
      .filter(r => !summary.error?.message || r !== summary.error.message)
      .map(r => String(r).split(/\r?\n/)[0]);
    if (compact.length) {
      console.log(`判定依据: ${compact.join('；')}`);
    }
  }
  if (summary.browser?.executable) {
    console.log(`无头浏览器: ${summary.browser.version ?? ''} (${summary.browser.executable})`);
  }

  if (summary.error) {
    console.error('');
    console.error(`[ERROR] ${summary.error.code ?? 'E_VERIFY_FAILED'}: ${summary.error.message}`);
  }

  for (const run of summary.runs ?? []) {
    const failed = (run.traceability ?? []).filter(r => r.verdict === 'failed');
    const notRun = (run.traceability ?? []).filter(r => r.verdict === 'not_run');
    const sigText = run.expectedSignatureMatch
      ? (run.expectedSignatureMatch.ok ? '签名匹配' : `签名不匹配(${(run.expectedSignatureMatch.reasons ?? []).join('；')})`)
      : '—';
    const cleanText = isCleanupClean(run.cleanup) ? '已清理' : `清理异常(${(run.cleanup?.errors ?? []).join('；')})`;
    console.log(
      `- [${run.mode}] productVerdict=${run.productVerdict} | ${sigText} | 失败=${failed.length} 未测=${notRun.length} | 清理=${cleanText}`
    );
    for (const row of failed) {
      const faultLoc = row.fault
        ? `${row.fault.task ?? ''} ${row.fault.file ?? ''} ${row.fault.symbol ?? row.fault.selector ?? ''}`.trim()
        : '';
      console.log(`    ✗ ${row.tcId}: ${row.symptom || row.actual}${faultLoc ? ` [责任: ${faultLoc}]` : ''}`);
    }
    for (const row of notRun) {
      console.log(`    ? ${row.tcId} (not_run): ${row.actual ?? '未执行'}`);
    }
  }

  console.log('');
  if (artifacts?.reportJsonPath) console.log(`VERIFICATION_REPORT_JSON=${resolve(artifacts.reportJsonPath)}`);
  if (artifacts?.evidenceMdPath) console.log(`EVIDENCE_MD=${resolve(artifacts.evidenceMdPath)}`);
  if (artifacts?.reportHtmlPath) console.log(`REPORT_HTML=${resolve(artifacts.reportHtmlPath)}`);
  if (absLogPath) console.log(`LOG_PATH=${resolve(absLogPath)}`);
  console.log(`EXIT_CODE=${exitCode}`);
}

async function writeMetaFile(artifacts, absLogPath) {
  const metaPath = process.env.VERIFY_META_FILE;
  if (!metaPath) return;
  const lines = [];
  if (artifacts?.reportHtmlPath) lines.push(`REPORT_HTML=${resolve(artifacts.reportHtmlPath)}`);
  if (artifacts?.evidenceMdPath) lines.push(`EVIDENCE_MD=${resolve(artifacts.evidenceMdPath)}`);
  if (artifacts?.reportJsonPath) lines.push(`VERIFICATION_REPORT_JSON=${resolve(artifacts.reportJsonPath)}`);
  if (absLogPath) lines.push(`LOG_PATH=${resolve(absLogPath)}`);
  await writeFile(metaPath, lines.join('\n') + '\n', 'utf8');
}

function makeFallbackRunId() {
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `run-${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    console.error(`[ERROR] ${err.message}\n`);
    console.error(usage());
    process.exitCode = 2;
    return 2;
  }

  if (options.help) {
    console.log(usage());
    process.exitCode = 0;
    return 0;
  }

  let summary;
  let artifacts = null;
  let absLogPath = '';

  try {
    summary = await runVerification({
      mode: options.mode,
      browserPath: options.browserPath,
      simulateMissingBrowser: options.simulateMissingBrowser,
      writeArtifacts: false,
      runId: options.runId,
    });
    const runDir = resolve(summary.runDir ?? join(CASE_ROOT, 'records', 'verification', summary.runId));
    summary.runDir = runDir;
    artifacts = await writeVerificationArtifacts(summary, runDir);
    if (summary.logPath) {
      absLogPath = resolve(runDir, summary.logPath);
    }
  } catch (err) {
    const fallbackId = options.runId || makeFallbackRunId();
    const runDir = resolve(CASE_ROOT, 'records', 'verification', fallbackId);
    await mkdir(runDir, { recursive: true });
    absLogPath = join(runDir, 'error.log');
    await writeFile(absLogPath, `${err?.stack ?? err?.message ?? String(err)}\n`, 'utf8');
    summary = {
      specId: 'SPEC-CAMPUS',
      specVersion: 'v1.0',
      contractVersion: 'quota.v2',
      runId: fallbackId,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      modeRequested: options.mode,
      modesExecuted: [],
      runDir,
      demoVerdict: 'failed',
      demoVerdictReasons: [err?.message ?? '验证执行发生未捕获异常'],
      error: {
        code: err?.code ?? 'E_VERIFY_UNHANDLED',
        message: err?.message ?? String(err),
        probed: err?.probed ?? null,
      },
      missingItems: ['验证过程中断，未能完成全部用例'],
      logPath: 'error.log',
      runs: [],
    };
    artifacts = await writeVerificationArtifacts(summary, runDir).catch(() => null);
  }

  const exitCode = computeExitCode(options.mode, summary);
  await writeMetaFile(artifacts, absLogPath).catch(() => {});
  printSummary(options.mode, summary, artifacts, absLogPath, exitCode);
  process.exitCode = exitCode;
  return exitCode;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
