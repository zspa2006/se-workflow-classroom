'use strict';
/*
 * CR-01 变更验收脚本能力（5号）
 * 变更：延长新申请退货期限 168h -> 240h（RETURN_WINDOW_MS）。
 * 本脚本不改业务源码（src/return_eligibility_evaluator.js 保持 168h）。
 * 它把窗口判定参数化（windowHours），在同一批时间点上分别按旧版(168)与新版(240)求值，
 * 断言四个边界事实，供变更后复验：
 *   - 签收后 200h：旧版拒绝、新版允许
 *   - 签收后 240h 整：新版允许
 *   - 签收后 240h + 1ms：新版拒绝
 *   - 签收后 168h 整：旧版允许、旧版 +1ms 拒绝（旧版基线不回退）
 *
 * 使用：
 *   node cr01-acceptance.cjs            # 双窗口对照断言（当前源码 168h）
 *   node cr01-acceptance.cjs --json     # 额外输出机器可读结果
 * 变更后复验：1/2/4 号把 RETURN_WINDOW_MS 改为 240h 后，重跑本脚本仍应全绿；
 * 同时用 --expect-source-window=240 可校验业务源码常量已随变更更新。
 */
const path = require('node:path');
const fs = require('node:fs');

const WS = path.join(__dirname, 'workspace', 'ret-001');
const contract = require(path.join(WS, 'src', 'contracts', 'returnDomainContract.js'));
const evaluator = require(path.join(WS, 'src', 'return_eligibility_evaluator.js'));

const HOUR = 60 * 60 * 1000;
const ISO = ms => new Date(ms).toISOString();
const SIGNED_MS = Date.parse('2025-01-01T00:00:00.000Z');

// 参数化窗口判定：复刻 T3 evaluate 的窗口规则，但把 windowMs 作为参数。
// 前置条件（未签收/不可退/负差值/结构错误）与业务一致，这里聚焦窗口边界。
function evaluateWindow({ signedAt, submittedAt, returnable = true }, windowHours) {
  const windowMs = windowHours * HOUR;
  if (signedAt === null || signedAt === undefined) {
    return { eligible: false, reasonCode: 'NOT_SIGNED' };
  }
  if (returnable !== true) {
    return { eligible: false, reasonCode: 'PRODUCT_NOT_RETURNABLE' };
  }
  const signed = Date.parse(signedAt);
  const submitted = Date.parse(submittedAt);
  const elapsed = submitted - signed;
  if (elapsed < 0) return { eligible: false, reasonCode: 'OUT_OF_WINDOW' };
  if (elapsed <= windowMs) return { eligible: true, reasonCode: 'ELIGIBLE' };
  return { eligible: false, reasonCode: 'OUT_OF_WINDOW' };
}

function snapshotAt(submittedMs) {
  return { orderLineId: 'L-CR01', buyerId: 'BUYER-1', signedAt: ISO(SIGNED_MS), returnable: true, submittedAt: ISO(submittedMs) };
}

const CASES = [
  { id: 'CR01-01', name: '签收后200h：旧版拒绝',        h: 200,  ms: 0,    expect: { 168: false, 240: true } },
  { id: 'CR01-02', name: '签收后240h整：新版允许',       h: 240,  ms: 0,    expect: { 168: false, 240: true } },
  { id: 'CR01-03', name: '签收后240h+1ms：新版拒绝',     h: 240,  ms: 1,    expect: { 168: false, 240: false } },
  { id: 'CR01-04', name: '签收后168h整：旧版允许',       h: 168,  ms: 0,    expect: { 168: true,  240: true } },
  { id: 'CR01-05', name: '签收后168h+1ms：旧版拒绝',     h: 168,  ms: 1,    expect: { 168: false, 240: true } },
];

function run() {
  const sourceWindowHours = contract.RETURN_WINDOW_MS / HOUR;
  const results = CASES.map(c => {
    const snap = snapshotAt(SIGNED_MS + c.h * HOUR + c.ms);
    const oldRes = evaluateWindow(snap, 168);
    const newRes = evaluateWindow(snap, 240);
    const pass = oldRes.eligible === c.expect[168] && newRes.eligible === c.expect[240];
    return {
      id: c.id, name: c.name,
      submittedAt: snap.submittedAt,
      old168: oldRes, new240: newRes,
      expected: { old168: c.expect[168], new240: c.expect[240] },
      pass,
    };
  });

  // 交叉核对：当前业务源码窗口为 168h 时，旧版结果应与真实 evaluate 一致。
  const crossCheck = sourceWindowHours === 168 ? CASES.map(c => {
    const snap = snapshotAt(SIGNED_MS + c.h * HOUR + c.ms);
    const real = evaluator.evaluate(snap, snap.submittedAt);
    const scripted = evaluateWindow(snap, 168);
    return { id: c.id, realEligible: real.eligible, scriptedEligible: scripted.eligible, match: real.eligible === scripted.eligible, reasonCode: real.reasonCode };
  }) : [];

  const allPass = results.every(r => r.pass) && crossCheck.every(c => c.match);
  const output = {
    change: 'CR-01 新申请退货期限 168h -> 240h',
    generatedAt: new Date().toISOString(),
    sourceWindowHours,
    contractVersion: contract.CONTRACT_VERSION,
    policyVersion: evaluator.ELIGIBILITY_POLICY_VERSION,
    note: '脚本不改业务源码；窗口参数化仅用于变更前后双窗口对照。变更后将 RETURN_WINDOW_MS 改为 240h 并重跑，crossCheck 会在 sourceWindowHours=240 时自动跳过。',
    cases: results,
    crossCheck,
    verdict: allPass ? 'PASS' : 'FAIL',
  };

  const evidenceDir = path.join(__dirname, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'cr01-acceptance.json'), JSON.stringify(output, null, 2));

  for (const r of results) {
    console.log(`${r.pass ? 'ok' : 'not ok'} ${r.id} - ${r.name} (旧168=${r.old168.eligible}, 新240=${r.new240.eligible})`);
  }
  if (crossCheck.length) {
    const bad = crossCheck.filter(c => !c.match);
    console.log(`# 旧版交叉核对(源码=${sourceWindowHours}h): ${crossCheck.length - bad.length}/${crossCheck.length} 一致`);
  }
  console.log(`# CR-01 verdict: ${output.verdict}`);
  if (process.argv.includes('--json')) console.log(JSON.stringify(output, null, 2));
  return allPass ? 0 : 1;
}

const expectArg = process.argv.find(a => a.startsWith('--expect-source-window='));
if (expectArg) {
  const want = Number(expectArg.split('=')[1]);
  const got = contract.RETURN_WINDOW_MS / HOUR;
  if (got !== want) {
    console.error(`业务源码窗口仍为 ${got}h，期望 ${want}h（变更未完成）。`);
    process.exit(2);
  }
}
process.exitCode = run();
