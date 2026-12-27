// Local verification only. Never construct a model adapter or read API credentials.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseDesignSpec } from '../lib/orchestration/contract-freeze.mjs';
import { IsolatedWorkspaceExecutor } from '../lib/runtime/workspace-executor.mjs';
import { checkWorkspace, testPath } from '../lib/runtime/static-check.mjs';
import { runNodeTestSuite, bindEvidenceToTestMatrix, matchesCriterion } from '../lib/runtime/verification-runner.mjs';
import { verifyGeneratedUI, missingAccessChecks } from '../lib/runtime/browser-flow.mjs';
import { runMeasuredLoad } from '../lib/runtime/load-evidence.mjs';
import { parseLoadTarget } from '../lib/runtime/load-check.mjs';
import { packageAndVerifyCleanDelivery } from '../lib/orchestration/delivery-agent.mjs';

const [workspace, specPath, output] = process.argv.slice(2);
if (!output) throw new Error('用法 node scripts/check-generated-workspace.mjs <workspace> <spec.md> <new-output-dir>');
const source = new IsolatedWorkspaceExecutor({ rootDir: workspace });
const out = resolve(output);
await mkdir(out);
const executor = new IsolatedWorkspaceExecutor({ rootDir: join(out, 'workspace') });
await executor.init();
const spec = await readFile(specPath, 'utf8');
const parsed = parseDesignSpec(spec);
const target = parseLoadTarget(spec);
const evidenceDir = join(out, 'evidence');
const entryServerFile = 'src/server.mjs';
const healthPath = '/health';
const report = { mode: 'local-verification', modelCalls: 0, status: 'checking', project: parsed.project };
const save = async () => writeFile(join(out, 'local-summary.json'), JSON.stringify(report, null, 2));

try {
  for (const path of await source.listFiles()) {
    if (/^(?:public|src|tests?|lib)\//.test(path) || /^package(?:-lock)?\.json$/.test(path)) {
      await executor.writeFileSafe(path, await readFile(source.resolveSafePath(path).fullPath), { binary: true });
    }
  }
  const paths = await executor.listFiles();
  const contractFiles = await Promise.all(paths.filter(p => p.startsWith('src/contracts/')).map(async path => ({
    path, content: await executor.readFileSafe(path),
  })));
  report.staticCheck = await checkWorkspace(executor, paths.filter(p => /\.(?:html|m?js)$/.test(p)), { contracts: contractFiles });
  if (report.staticCheck.errors.length) throw new Error(report.staticCheck.errors.join('\n'));
  const testFiles = paths.filter(p => testPath.test(p));
  const acceptance = testFiles.filter(p => /^tests?\/acceptance[./]/.test(p));
  const regression = testFiles.filter(p => !acceptance.includes(p));
  const srv = await executor.startServer({ entryFile: entryServerFile, healthPath });
  report.health = srv.healthStatus;
  const visual = await verifyGeneratedUI({ executor, url:srv.url, spec, apis:parsed.apis, evidenceDir });
  await executor.stopAllServers();
  report.visual = visual;
  console.log('visual', visual.status, visual.viewports.map(v => v.width));
  if (visual.status !== 'passed') throw new Error(visual.reason || '双视口检查失败');
  const suites = [];
  for (const [suiteName, files] of [['acceptance', acceptance], ['regression', regression]]) {
    if (!files.length && suiteName === 'regression') continue;
    const suite = await runNodeTestSuite(executor, files, {
      evidenceDir, suiteName, timeoutMs: 45000, apis: suiteName === 'acceptance' ? parsed.apis : [],
    });
    suites.push(suite);
    console.log(suiteName, suite.passed, '/', suite.total);
    if (suite.status !== 'passed') throw new Error(suite.stderr || suite.stdout.slice(-2500));
    if (parsed.testMatrix.length && suite.cases.some(c => !parsed.testMatrix.some(r => matchesCriterion(c.name, r.acId)))) {
      throw new Error('存在未关联验收编号的用例');
    }
  }
  report.tests = suites.map(({ suiteName, total, passed, failed, exitCode }) => ({ suiteName, total, passed, failed, exitCode }));
  report.httpCoverage = suites[0].httpCoverage;
  const denied = missingAccessChecks(spec, report.httpCoverage);
  if (denied.length) throw new Error('缺少权限拒绝检查 ' + denied.join('、'));
  const uncovered = report.httpCoverage.filter(r => !r.successful);
  if (uncovered.length) throw new Error('未成功请求的规格接口 ' + uncovered.map(r => r.method + ' ' + r.path).join('、'));
  if (bindEvidenceToTestMatrix(parsed.testMatrix, [suites[0]], null, 'acceptance').some(r => r.status !== 'passed')) throw new Error('集成验收编号覆盖不足');
  report.testMatrix = bindEvidenceToTestMatrix(parsed.testMatrix, suites, visual, 'acceptance');
  if (report.testMatrix.some(r => r.status !== 'passed')) throw new Error('验收矩阵存在未通过项');
  await executor.writeFileSafe('docs/acceptance.json', JSON.stringify(report.testMatrix.map(r => ({
    ...r, evidenceRefs: r.evidenceRefs.map(path => 'evidence/' + basename(path)),
  })), null, 2));
  await executor.writeFileSafe('start-local.cmd', '@echo off\r\ncd /d "%~dp0"\r\necho http://127.0.0.1:3000/\r\nnode src/server.mjs\r\npause\r\n');
  for (const path of visual.screenshots) {
    await executor.writeFileSafe('evidence/' + basename(path), await readFile(path), { binary: true });
  }
  for (const suite of suites) {
    const tap = await readFile(suite.evidencePath, 'utf8');
    await executor.writeFileSafe('evidence/' + basename(suite.evidencePath), tap.replaceAll(process.execPath, 'node'));
  }
  const pack = async name => {
    const verification = await packageAndVerifyCleanDelivery({
      executor, entryServerFile, healthPath, testFiles, archivePath: join(out, name + '.zip'),
      loadEvidence: report.load ? {target, report:report.load} : null,
      expectedCases: suites.flatMap(s => s.cases.map(c => c.name)),
    });
    if (!verification.passed) throw new Error(verification.errors.join('；'));
    console.log('Cold start', verification.coldStartPassed, verification.testSummary, verification.archivePath);
    return verification;
  };
  if (target) {
    report.status = 'load_running';
    await save();
    console.log('Local load check', target);
    const service = await executor.startServer({ entryFile:entryServerFile, healthPath });
    report.load = await runMeasuredLoad({ executor, url:service.url, spec, apis:parsed.apis, signal:new AbortController().signal });
    await executor.stopAllServers();
    if (!report.load.passed) throw new Error('P95 超过规格上限');
  }
  report.deliveryVerification = await pack('local-verified');
  report.status = 'local_verified';
} catch (error) {
  report.status = 'local_failed';
  report.reason = error.message;
  throw error;
} finally {
  await executor.stopAllServers();
  await save();
}
