'use strict';
/*
 * 混合缺陷分派台账（5号）
 * 说明：M1~M6 是业务模块编号，与组员编号无关。
 *   M4 = 退款指令与对账（T5 实现 / T11 单测 / T17 评审 / T21 联调），责任文件 src/application/refundOrchestrator.js
 *   M5 = 买家进度页与客服工作台（T6 实现 / T12 单测 / T18 评审），责任文件 src/ui/*
 * 缺陷：
 *   DEF-M4 重复成功流水（响应丢失后重复退款，渠道两笔）
 *   DEF-M5 窄屏按钮遮挡（390 宽真实点击被挡）
 * 三个隔离场景来自 verify.cjs 的内存注入，不改原始流水/截图：
 *   run-bad        : 两个缺陷同时存在
 *   only-M4-fixed  : M4 已修、M5 未修
 *   RET-001        : 全量回归，全部通过
 */
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
const WS = join(__dirname, 'workspace', 'ret-001');
const { verify } = require(join(WS, 'verify', 'verify.cjs'));

const evidenceDir = join(__dirname, 'evidence');
mkdirSync(evidenceDir, { recursive: true });

const MODULES = {
  M4: { name: '退款指令与对账', tasks: ['T5', 'T11', 'T17', 'T21'], ownerFile: 'src/application/refundOrchestrator.js' },
  M5: { name: '买家进度页与客服工作台', tasks: ['T6', 'T12', 'T18'], ownerFile: 'src/ui/' },
};

function scenario(runId) {
  const r = verify(runId);
  const issues = r.issues || [];
  const hasM4 = issues.includes('M4');
  const hasM5 = issues.includes('M5');
  return {
    runId,
    verdict: r.verdict,
    issues,
    failedCases: (r.cases || []).filter(c => !c.pass).map(c => c.id),
    defectStates: {
      'DEF-M4': !hasM4 ? '已关闭' : '未关闭',
      'DEF-M5': !hasM5 ? '已关闭' : '未关闭',
    },
    releaseDecision: r.verdict === '可发布' ? '可发布' : '拒绝发布',
  };
}

const definitions = {
  'DEF-M4': { module: 'M4', task: 'T5', title: '重复成功流水（响应丢失后重复退款）', evidence: 'chain.json / results.tap (TC4-AC07-01, AC-11)' },
  'DEF-M5': { module: 'M5', task: 'T6', title: '窄屏按钮遮挡（390 宽真实点击被挡）', evidence: 'views.json / *390.png (AC-09)' },
};

const scenarios = ['run-bad', 'only-M4-fixed', 'RET-001'].map(scenario);

// 以 only-M4-fixed 为演示主场景：M4 已关闭、M5 未关闭、拒绝发布
const midway = scenarios.find(s => s.runId === 'only-M4-fixed');
const final = scenarios.find(s => s.runId === 'RET-001');
const initial = scenarios.find(s => s.runId === 'run-bad');

const ledger = {
  generatedAt: new Date().toISOString(),
  moduleLegend: MODULES,
  note: 'M1~M6 是业务模块编号，与组员编号无对应关系；台账按模块任务编号派发与核销。',
  defects: Object.entries(definitions).map(([id, d]) => ({
    id, ...d,
    assignedTo: `${d.module}/${d.task}`,
    status: final.defectStates[id] === '已关闭' ? '已关闭' : '未关闭',
    evidence: d.evidence,
  })),
  scenarios,
  demonstration: {
    initial: { verdict: initial.verdict, release: initial.releaseDecision, states: initial.defectStates },
    afterM4Fixed: { verdict: midway.verdict, release: midway.releaseDecision, states: midway.defectStates, note: '第一项(DEF-M4)已关闭、第二项(DEF-M5)未关闭，仍拒绝发布' },
    afterFullRegression: { verdict: final.verdict, release: final.releaseDecision, states: final.defectStates, note: '完整回归全部通过，方可发布' },
  },
  timeline: [
    { step: 1, action: 'run-bad 双缺陷注入', result: initial.verdict, release: initial.releaseDecision },
    { step: 2, action: '修复 M4 后 only-M4-fixed', result: midway.verdict, release: midway.releaseDecision, states: midway.defectStates },
    { step: 3, action: '完整回归 RET-001', result: final.verdict, release: final.releaseDecision, states: final.defectStates },
  ],
  verdict: final.verdict === '可发布' && midway.verdict === '不发布' && midway.defectStates['DEF-M4'] === '已关闭' && midway.defectStates['DEF-M5'] === '未关闭' ? 'PASS' : 'FAIL',
};

writeFileSync(join(evidenceDir, 'defect-ledger.json'), JSON.stringify(ledger, null, 2));
writeFileSync(join(evidenceDir, 'defect-ledger-scenarios.json'), JSON.stringify(scenarios, null, 2));

console.log('=== 混合缺陷分派台账 ===');
for (const s of scenarios) {
  console.log(`${s.runId}: ${s.verdict} | ${s.releaseDecision} | M4=${s.defectStates['DEF-M4']} M5=${s.defectStates['DEF-M5']} | issues=${s.issues.join(',')}`);
}
console.log('台账判定:', ledger.verdict);
process.exitCode = ledger.verdict === 'PASS' ? 0 : 1;
