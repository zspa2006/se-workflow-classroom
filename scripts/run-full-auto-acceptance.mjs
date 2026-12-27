#!/usr/bin/env node
/**
 * 一键全自动编排真实验收 CLI：
 * 用法：DEEPSEEK_API_KEY=sk-... node scripts/run-full-auto-acceptance.mjs --spec <设计规格路径.md>
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';

const args = process.argv.slice(2);
const specIdx = args.indexOf('--spec');
const specPath = specIdx >= 0 ? args[specIdx + 1] : null;
const budgetIdx = args.indexOf('--budget-fen');
const globalBudgetFen = budgetIdx >= 0 ? Number(args[budgetIdx + 1]) : 1500;
const roundCallsIdx = args.indexOf('--round-calls');
const roundMaxCalls = roundCallsIdx >= 0 ? Number(args[roundCallsIdx + 1]) : 12;
const noVisual = args.includes('--no-visual');

if (!specPath) {
  console.error('用法：DEEPSEEK_API_KEY=sk-... node scripts/run-full-auto-acceptance.mjs --spec <设计规格.md> [--budget-fen 1500] [--round-calls 12]');
  process.exit(2);
}

const specText = await readFile(resolve(specPath), 'utf8');
const baseRunsDir = resolve('.se-workflow-runs');
const apiKey = process.env.DEEPSEEK_API_KEY?.trim() || null;
const model = process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash';

const orch = new FullAutoOrchestrator({
  baseRunsDir,
  specText,
  model,
  apiKey,
  limits: { globalBudgetFen, roundMaxCalls },
  enableVisualCheck: !noVisual,
});

orch.subscribe(ev => {
  if (ev.type === 'log') {
    console.log(`[${ev.payload.at.slice(11, 19)}] [${ev.payload.actor}] ${ev.payload.message}`);
  }
});

const result = await orch.run();
const summaryPath = join(orch.runDir, 'acceptance-summary.json');
await writeFile(summaryPath, JSON.stringify(result, null, 2), 'utf8');

console.log('\n=== 全自动验收终态 ===');
console.log('Run ID:', result.runId);
console.log('Status:', result.status);
console.log('Last Succeeded Stage:', result.lastSucceededStage || 'none');
console.log('Stop Reason:', result.stopReason || '-');
console.log('Recovery Point:', result.recoveryPoint || '-');
console.log('Tests:', `${result.metrics.passedTests}/${result.metrics.totalTests} (${result.metrics.passRate}%)`);
console.log('AC Coverage:', `${result.metrics.acPassed}/${result.metrics.acTotal}`);
console.log('Visual:', result.visualResult?.status ?? 'not_executed');
if (result.loadResult) {
  const { requests, observedP95Ms, p95Ms, audit } = result.loadResult;
  console.log('Load:', requests, 'requests, P95', observedP95Ms, 'ms, target', p95Ms, 'ms');
  console.log('Verified samples:', audit?.verifiedRequests ?? 0, 'above target:', audit?.aboveTarget ?? '-');
}
console.log('clean-env coldStartPassed:', result.deliveryVerification?.coldStartPassed ?? false);
console.log('Budget:', `${result.budget.totalUsage.calls} calls, ¥${result.budget.totalCostYuan}, rollovers=${result.budget.roundRollovers.length}`);
console.log('Summary JSON:', summaryPath);
if (result.archivePath) console.log('Deliverable ZIP:', result.archivePath);

process.exit(result.status === 'delivered' ? 0 : 1);
