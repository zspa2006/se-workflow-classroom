/*
 * 6 号部署演示：RET-001 v1.0 基线 → CR-01 运行期策略切换（同进程 v1.0.0 → v1.1.0）→ 回退 v1.0.0
 *
 * 脚本实际启动 deploy/ret-001-v1.0 的本地服务（端口随机），并通过真实 HTTP 接口完成：
 *   1) 部署基线：保存一笔待验货订单（SEED-WAIT）与一笔已退款订单（SEED-PAID）的单号、版本、策略版本、渠道流水
 *   2) v1.0（168h）：签收后 200h 的新申请被拒绝（OUT_OF_WINDOW）
 *   3) 同进程切换到 v1.1.0（240h，依据 2 号审批 CR2 / 5 号新版结论），不重启、内存存储不丢单
 *   4) 切换前后旧单（SEED-WAIT、SEED-PAID）状态 / 版本 / 策略版本 / 流水完全一致
 *   5) v1.1：签收后 200h 新申请允许（WAIT_INSPECTION，policyVersion 1.1.0），验货通过后产生退款；
 *      签收后 240h+1ms 新申请被拒绝
 *   6) 回退前暂停派发（autoRefund=false），核对无在途退款指令，回退到 v1.0.0 后恢复派发
 *   7) 回退后已产生退款不撤销、不重复（状态/流水/退款调用次数不变）；新申请恢复 168h（200h 被拒绝）
 *   8) 使用角色 4 提供的 RET_DATA_FILE 持久化，重启进程不丢单、不重复退款，策略版本随快照恢复
 *   9) 无头浏览器截图关键界面，输出到 docs/ret001-6号/evidence/
 *
 * 运行：node scripts/role6-policy-demo.mjs
 * 输出：docs/ret001-6号/evidence/role6-evidence.json 及截图
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);
const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..');
const EVIDENCE_DIR = path.resolve(REPO_ROOT, 'docs', 'ret001-6号', 'evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
const DATA_FILE = path.join(EVIDENCE_DIR, 'role6-state.json');
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, 'role6-evidence.json');

const { createRetServer } = require(path.join(APP_DIR, 'src', 'server', 'appServer.js'));
const { drill } = require(path.join(APP_DIR, 'verify', 'rollback.cjs'));
const { findBrowserExecutable, launchHeadlessBrowser } = await import(
  pathToFileURL(path.join(REPO_ROOT, 'case', 'verify', 'browser.mjs')).href
);

const HOUR_MS = 60 * 60 * 1000;
const evidence = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  appDir: APP_DIR,
  approval: {
    source: '2号 给6号-审批决定.json（docs/ret001-2号）',
    proposalId: 'CR2',
    status: 'approved',
    rule: 'CR-01 新申请退货期限 168 小时 → 240 小时；旧申请沿用受理时策略',
    rejectedProposal: 'CR1 驳回后仍为 168 小时（v1.0 原文保留）',
    resultingSpecVersion: 'v1.1',
  },
  policyVersions: {
    '1.0.0': { returnWindowHours: 168, eligibilityPolicyVersion: 'RET-ELIG-1.0.0', specVersion: 'v1.0' },
    '1.1.0': { returnWindowHours: 240, eligibilityPolicyVersion: 'RET-ELIG-1.1.0', specVersion: 'v1.1' },
  },
  screenshots: [],
  steps: [],
};

function logStep(name, detail) {
  const step = { name, at: new Date().toISOString(), detail };
  evidence.steps.push(step);
  console.log(`[role6] ${name}`);
  return step;
}

async function call(baseUrl, method, pathname, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function login(baseUrl, accountId) {
  const r = await call(baseUrl, 'POST', '/v1/demo/session', { body: { accountId } });
  assert.equal(r.status, 200, `login ${accountId} 失败: ${JSON.stringify(r.data)}`);
  return { token: r.data.token, account: r.data.account };
}

function pickOrderView(trace) {
  const rec = trace.returnRecord || {};
  const r = trace.refundInstruction || null;
  return {
    returnId: rec.returnId,
    status: rec.status,
    version: rec.version,
    policyVersion: rec.policyVersion || null,
    eligibilityPolicyVersion: rec.eligibilityPolicyVersion || null,
    eligibilityReasonCode: rec.eligibilityReasonCode || null,
    refundConfirmed: rec.refundConfirmed === true,
    providerRef: rec.providerRef || null,
    refundInstruction: r ? { state: r.state, providerRef: r.providerRef || null, amountFen: r.amountFen, attempts: r.attempts || 0 } : null,
    calls: trace.calls || {},
    successCount: trace.successCount || 0,
    providerLedger: trace.providerLedger || [],
    audits: (trace.audits || []).map((a) => ({ eventId: a.eventId, fromStatus: a.fromStatus, toStatus: a.toStatus, reason: a.reason })),
  };
}

function stable(v) {
  return JSON.stringify(v);
}

async function traceOf(baseUrl, adminToken, returnId) {
  const r = await call(baseUrl, 'GET', `/v1/demo/control/trace/${encodeURIComponent(returnId)}`, { token: adminToken });
  assert.equal(r.status, 200, `trace ${returnId} 失败: ${JSON.stringify(r.data)}`);
  return r.data;
}

async function getPolicy(baseUrl, adminToken) {
  const r = await call(baseUrl, 'GET', '/v1/demo/control/policy', { token: adminToken });
  assert.equal(r.status, 200);
  return r.data;
}

async function getState(baseUrl, adminToken) {
  const r = await call(baseUrl, 'GET', '/v1/demo/control/state', { token: adminToken });
  assert.equal(r.status, 200);
  return r.data;
}

async function submitReturn(baseUrl, buyerToken, orderLineId, idemKey, reasonCode = 'NO_LONGER_NEEDED') {
  const r = await call(baseUrl, 'POST', '/v1/returns', {
    token: buyerToken,
    headers: { 'Idempotency-Key': idemKey },
    body: { orderLineId, reasonCode },
  });
  assert.equal(r.status, 201, `提交退货失败 ${orderLineId}: ${JSON.stringify(r.data)}`);
  return r.data;
}

function screenshotManifest(name, description) {
  evidence.screenshots.push({ file: name, description });
}

async function demoConsoleShot(browser, baseUrl, { file, traceId, expectTexts = [] }) {
  await browser.withPage(
    {
      url: `${baseUrl}/`,
      width: 1440,
      height: 1000,
      initialSelector: '[data-account-id="DEMO-ADMIN"]',
    },
    async (p) => {
      await p.evaluate(`document.querySelector('[data-account-id="DEMO-ADMIN"]').click()`);
      await p.waitFor(`document.body.innerText.includes('演示管理员控制台模式')`);
      await p.evaluate(`(() => {
        const summary = Array.from(document.querySelectorAll('summary')).find((s) => s.innerText.includes('演示控制台'));
        if (summary) summary.click();
      })()`);
      await p.waitFor(`document.querySelector('[data-testid="policy-active"]') !== null`);
      await p.waitFor(`document.querySelector('[data-testid="policy-active"]').innerText.includes('退货期限')`);
      if (traceId) {
        await p.evaluate(`(() => {
          const input = document.querySelector('input[aria-label="追踪退货单号"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(input, ${JSON.stringify(traceId)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await p.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) => b.innerText.trim() === '查询追踪');
          btn.click();
        })()`);
        await p.waitFor(`document.body.innerText.includes(${JSON.stringify(traceId)}) && document.body.innerText.includes('审计序列')`);
        await p.evaluate(`document.querySelectorAll('details').forEach((d) => { d.open = true; })`);
        await p.sleep(150);
      }
      const body = await p.evaluate('document.body.innerText');
      for (const t of expectTexts) {
        assert.ok(body.includes(t), `界面缺少预期文本「${t}」（截图 ${file}）`);
      }
      await p.captureScreenshot(path.join(EVIDENCE_DIR, file), { fullPage: true });
      const pageErrors = p.getTelemetry().pageErrors;
      assert.equal(pageErrors.length, 0, `页面错误: ${pageErrors.join('; ')}`);
    }
  );
  screenshotManifest(file, traceId ? `DEMO-ADMIN 演示控制台（含策略版本与 ${traceId} 只读追踪）` : 'DEMO-ADMIN 演示控制台（策略版本）');
}

async function buyerShot(browser, baseUrl, { file, returnId, expectTexts = [] }) {
  await browser.withPage(
    {
      url: `${baseUrl}/?returnId=${encodeURIComponent(returnId)}`,
      width: 1440,
      height: 1000,
      initialSelector: '[data-account-id="BUYER-1"]',
    },
    async (p) => {
      await p.evaluate(`document.querySelector('[data-account-id="BUYER-1"]').click()`);
      await p.waitFor(`document.body.innerText.includes('买家 · BUYER-1')`);
      await p.waitFor(`document.body.innerText.includes(${JSON.stringify(returnId)})`);
      await p.sleep(350);
      const body = await p.evaluate('document.body.innerText');
      for (const t of expectTexts) {
        assert.ok(body.includes(t), `买家页缺少预期文本「${t}」（截图 ${file}）`);
      }
      await p.captureScreenshot(path.join(EVIDENCE_DIR, file), { fullPage: true });
      const pageErrors = p.getTelemetry().pageErrors;
      assert.equal(pageErrors.length, 0, `页面错误: ${pageErrors.join('; ')}`);
    }
  );
  screenshotManifest(file, `买家进度页 ${returnId}`);
}

async function main() {
  if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE);

  const browserInfo = { executable: null };
  try {
    browserInfo.executable = findBrowserExecutable().executable;
  } catch (err) {
    browserInfo.error = err.message;
  }

  let app = await createRetServer({
    port: 0,
    host: '127.0.0.1',
    demoControls: true,
    dataFile: DATA_FILE,
    logger: null,
  });
  evidence.server = { baseUrl: app.baseUrl, dataFile: DATA_FILE };

  const admin = await login(app.baseUrl, 'DEMO-ADMIN');
  const buyer1 = await login(app.baseUrl, 'BUYER-1');
  const buyer2 = await login(app.baseUrl, 'BUYER-2');
  const wh = await login(app.baseUrl, 'WH-1');

  // 浏览器（可选：失败时仍保留全部接口证据）
  let browser = null;
  if (browserInfo.executable) {
    browser = await launchHeadlessBrowser({
      executable: browserInfo.executable,
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ret001-role6-')),
    });
  }

  try {
    /* ============ 1. 部署基线 v1.0 ============ */
    const policy0 = await getPolicy(app.baseUrl, admin.token);
    assert.equal(policy0.activeVersion, '1.0.0');
    assert.equal(policy0.active.returnWindowHours, 168);
    const state0 = await getState(app.baseUrl, admin.token);
    const baseMs = state0.clock.initialMs;
    const waitId = state0.aliases['SEED-WAIT'];
    const paidId = state0.aliases['SEED-PAID'];
    assert.ok(waitId && paidId, `缺少种子单号: ${JSON.stringify(state0.aliases)}`);
    const waitTraceBefore = await traceOf(app.baseUrl, admin.token, waitId);
    const paidTraceBefore = await traceOf(app.baseUrl, admin.token, paidId);
    const waitBefore = pickOrderView(waitTraceBefore);
    const paidBefore = pickOrderView(paidTraceBefore);
    assert.equal(waitBefore.status, 'WAIT_INSPECTION');
    assert.equal(waitBefore.version, 2);
    assert.equal(waitBefore.policyVersion, '1.0.0');
    assert.equal(paidBefore.status, 'REFUNDED');
    assert.equal(paidBefore.version, 5);
    assert.equal(paidBefore.policyVersion, '1.0.0');
    assert.equal(paidBefore.refundConfirmed, true);
    assert.ok(paidBefore.providerLedger.length >= 1, '已退款种子单应有渠道流水');
    evidence.baseline = {
      policy: { activeVersion: policy0.activeVersion, active: policy0.active },
      clockNowIso: state0.nowIso,
      baseMs,
      waitOrder: waitBefore,
      paidOrder: paidBefore,
    };
    logStep('部署基线 v1.0：待验货单与已退款单已保存', { waitId, paidId });

    if (browser) {
      await demoConsoleShot(browser, app.baseUrl, {
        file: '01-baseline-v1.0-demo-console.png',
        traceId: waitId,
        expectTexts: ['v1.0.0', '168 小时', `RET-ELIG-1.0.0`],
      });
      await buyerShot(browser, app.baseUrl, {
        file: '02-baseline-buyer-progress-paid.png',
        returnId: paidId,
        expectTexts: ['退款已完成', '渠道已确认退款', '策略版本', 'v1.0.0'],
      });
    }

    /* ============ 2. v1.0（168h）下 200h 新申请被拒绝 ============ */
    const adv1 = await call(app.baseUrl, 'POST', '/v1/demo/control/clock/advance', { token: admin.token, body: { hours: 176 } });
    assert.equal(adv1.status, 200);
    const reject200v10 = await submitReturn(app.baseUrl, buyer1.token, 'OL-DEMO-TIMEOUT', 'ROLE6-V10-200H');
    assert.equal(reject200v10.status, 'REJECTED');
    assert.equal(reject200v10.eligibilityReasonCode, 'OUT_OF_WINDOW');
    const reject200v10Trace = pickOrderView(await traceOf(app.baseUrl, admin.token, reject200v10.returnId));
    assert.equal(reject200v10Trace.policyVersion, '1.0.0');
    assert.equal(reject200v10Trace.eligibilityPolicyVersion, 'RET-ELIG-1.0.0');
    assert.equal(reject200v10Trace.eligibilityReasonCode, 'OUT_OF_WINDOW');
    evidence.v10Reject200h = {
      nowIso: adv1.data.nowIso,
      orderLineId: 'OL-DEMO-TIMEOUT',
      elapsedHours: 200,
      returnId: reject200v10.returnId,
      result: reject200v10Trace,
    };
    logStep('v1.0 基线：200h 新申请被拒绝（OUT_OF_WINDOW）', { returnId: reject200v10.returnId });

    /* ============ 3. 同进程切换到 v1.1.0 ============ */
    const switchRes = await call(app.baseUrl, 'POST', '/v1/demo/control/policy/switch', {
      token: admin.token,
      body: {
        version: '1.1.0',
        reason: '依据 2 号批准记录 CR-01/CR2 与 5 号新版结论：仅新申请延长至 240 小时，旧申请沿用受理时策略',
        approvalRef: 'CR-01 / CR2',
      },
    });
    assert.equal(switchRes.status, 200, `切换失败: ${JSON.stringify(switchRes.data)}`);
    assert.equal(switchRes.data.activeVersion, '1.1.0');
    assert.equal(switchRes.data.active.returnWindowHours, 240);
    assert.equal(switchRes.data.entry.fromVersion, '1.0.0');
    assert.equal(switchRes.data.entry.toVersion, '1.1.0');

    // 同一进程/同一 store：旧单切换前后完全一致
    const waitTraceAfter = await traceOf(app.baseUrl, admin.token, waitId);
    const paidTraceAfter = await traceOf(app.baseUrl, admin.token, paidId);
    const waitAfter = pickOrderView(waitTraceAfter);
    const paidAfter = pickOrderView(paidTraceAfter);
    assert.equal(stable(waitAfter), stable(waitBefore), '切换后待验货旧单状态/版本/流水应完全一致');
    assert.equal(stable(paidAfter), stable(paidBefore), '切换后已退款旧单状态/版本/流水应完全一致');
    evidence.switch = {
      entry: switchRes.data.entry,
      activeAfter: switchRes.data.active,
      oldOrdersUnchanged: true,
      oldOrders: { waitOrder: waitAfter, paidOrder: paidAfter },
    };
    logStep('同进程切换到 v1.1.0：旧单状态/版本/流水不变', { entry: switchRes.data.entry.id });

    if (browser) {
      await demoConsoleShot(browser, app.baseUrl, {
        file: '03-switch-v1.1-old-order-unchanged.png',
        traceId: waitId,
        expectTexts: ['v1.1.0', '240 小时', 'RET-ELIG-1.1.0', 'v1.0.0→v1.1.0'],
      });
    }

    /* ============ 4. v1.1 下 200h 新申请允许，并完成退款 ============ */
    const allow200v11 = await submitReturn(app.baseUrl, buyer1.token, 'OL-DEMO-LOSE-RESP', 'ROLE6-V11-200H');
    assert.equal(allow200v11.status, 'WAIT_INSPECTION');
    assert.equal(allow200v11.eligibilityReasonCode, 'ELIGIBLE');
    const allow200v11Trace0 = pickOrderView(await traceOf(app.baseUrl, admin.token, allow200v11.returnId));
    assert.equal(allow200v11Trace0.policyVersion, '1.1.0');
    assert.equal(allow200v11Trace0.eligibilityPolicyVersion, 'RET-ELIG-1.1.0');
    // 验货通过 → 自动退款
    const insp = await call(app.baseUrl, 'POST', `/v1/returns/${encodeURIComponent(allow200v11.returnId)}/inspection`, {
      token: wh.token,
      body: { eventId: 'ROLE6-INSP-PASS-V11', result: 'PASS', version: allow200v11.version },
    });
    assert.equal(insp.status, 200, `验货失败: ${JSON.stringify(insp.data)}`);
    assert.equal(insp.data.status, 'REFUNDED');
    assert.equal(insp.data.refundConfirmed, true);
    const allow200v11Trace1 = pickOrderView(await traceOf(app.baseUrl, admin.token, allow200v11.returnId));
    assert.equal(allow200v11Trace1.status, 'REFUNDED');
    assert.equal(allow200v11Trace1.refundConfirmed, true);
    assert.equal(allow200v11Trace1.providerLedger.length, 1);
    assert.equal(allow200v11Trace1.calls.refund, 1);
    const refundedV11 = allow200v11Trace1;
    evidence.v11Allow200h = {
      orderLineId: 'OL-DEMO-LOSE-RESP',
      elapsedHours: 200,
      returnId: allow200v11.returnId,
      beforeInspection: allow200v11Trace0,
      afterRefund: refundedV11,
    };
    logStep('v1.1：200h 新申请允许（policyVersion 1.1.0）并已产生退款', {
      returnId: allow200v11.returnId,
      refunds: refundedV11.calls.refund,
      providerRef: refundedV11.providerRef,
    });

    if (browser) {
      await demoConsoleShot(browser, app.baseUrl, {
        file: '04-switch-v1.1-new-200h-allowed.png',
        traceId: allow200v11.returnId,
        expectTexts: ['v1.1.0', 'REFUNDED', 'RET-ELIG-1.1.0'],
      });
    }

    /* ============ 5. v1.1 下 240h+1ms 新申请被拒绝 ============ */
    const adv2 = await call(app.baseUrl, 'POST', '/v1/demo/control/clock/advance', {
      token: admin.token,
      body: { hours: 40, ms: 1 },
    });
    assert.equal(adv2.status, 200);
    const reject240v11 = await submitReturn(app.baseUrl, buyer1.token, 'OL-DEMO-LATE-CONFIRM', 'ROLE6-V11-240H-1MS');
    assert.equal(reject240v11.status, 'REJECTED');
    assert.equal(reject240v11.eligibilityReasonCode, 'OUT_OF_WINDOW');
    const reject240v11Trace = pickOrderView(await traceOf(app.baseUrl, admin.token, reject240v11.returnId));
    assert.equal(reject240v11Trace.policyVersion, '1.1.0');
    assert.equal(reject240v11Trace.eligibilityPolicyVersion, 'RET-ELIG-1.1.0');
    assert.equal(reject240v11Trace.eligibilityReasonCode, 'OUT_OF_WINDOW');
    evidence.v11Boundary240hPlus1ms = {
      nowIso: adv2.data.nowIso,
      orderLineId: 'OL-DEMO-LATE-CONFIRM',
      elapsedHours: '240h+1ms',
      returnId: reject240v11.returnId,
      result: reject240v11Trace,
    };
    logStep('v1.1：240h+1ms 新申请被拒绝（OUT_OF_WINDOW）', { returnId: reject240v11.returnId });

    if (browser) {
      await demoConsoleShot(browser, app.baseUrl, {
        file: '05-switch-v1.1-240h-boundary-rejected.png',
        traceId: reject240v11.returnId,
        expectTexts: ['v1.1.0', 'REJECTED', 'OUT_OF_WINDOW', 'RET-ELIG-1.1.0'],
      });
    }

    /* ============ 6. 回退前暂停派发、核对在途退款、回退、恢复 ============ */
    const pause = await call(app.baseUrl, 'POST', '/v1/demo/control/workers', {
      token: admin.token,
      body: { autoRefund: false },
    });
    assert.equal(pause.status, 200);
    assert.equal(pause.data.workerConfig.autoRefund, false);
    const inflight = await call(app.baseUrl, 'GET', '/v1/demo/control/inflight', { token: admin.token });
    assert.equal(inflight.status, 200);
    assert.equal(inflight.data.refundingReturns.length, 0, '回退前不应有 REFUNDING 在途单');
    assert.equal(inflight.data.refundInstructions.length, 0, '回退前不应有未决退款指令');
    evidence.rollback = {
      pause: pause.data,
      inflightBeforeRollback: inflight.data,
    };

    const rollbackRes = await call(app.baseUrl, 'POST', '/v1/demo/control/policy/rollback', {
      token: admin.token,
      body: {
        reason: 'CR-01 回退：恢复 168 小时基线；已产生的退款不撤销、不重复提交',
        approvalRef: 'CR-01 / CR2',
      },
    });
    assert.equal(rollbackRes.status, 200, `回退失败: ${JSON.stringify(rollbackRes.data)}`);
    assert.equal(rollbackRes.data.activeVersion, '1.0.0');
    assert.equal(rollbackRes.data.active.returnWindowHours, 168);
    assert.equal(rollbackRes.data.entry.action, 'rollback');
    assert.equal(rollbackRes.data.entry.fromVersion, '1.1.0');
    assert.equal(rollbackRes.data.entry.toVersion, '1.0.0');

    // 回退后：已产生退款不撤销、不重复
    const refundedV11AfterRollback = pickOrderView(await traceOf(app.baseUrl, admin.token, refundedV11.returnId));
    assert.equal(refundedV11AfterRollback.status, 'REFUNDED');
    assert.equal(refundedV11AfterRollback.refundConfirmed, true);
    assert.equal(refundedV11AfterRollback.policyVersion, '1.1.0');
    assert.equal(refundedV11AfterRollback.providerRef, refundedV11.providerRef);
    assert.equal(stable(refundedV11AfterRollback.providerLedger), stable(refundedV11.providerLedger));
    assert.equal(refundedV11AfterRollback.calls.refund, 1);
    const paidAfterRollback = pickOrderView(await traceOf(app.baseUrl, admin.token, paidId));
    assert.equal(stable(paidAfterRollback), stable(paidBefore), '回退后基线已退款单应完全不变');
    const waitAfterRollback = pickOrderView(await traceOf(app.baseUrl, admin.token, waitId));
    assert.equal(stable(waitAfterRollback), stable(waitBefore), '回退后待验货旧单应完全不变');
    evidence.rollback.entry = rollbackRes.data.entry;
    evidence.rollback.activeAfter = rollbackRes.data.active;
    evidence.rollback.historyAfter = rollbackRes.data.history;
    evidence.rollback.unrevoked = {
      v11RefundedOrder: refundedV11AfterRollback,
      paidOrderUnchanged: paidAfterRollback,
      waitOrderUnchanged: waitAfterRollback,
    };
    logStep('回退到 v1.0.0：已产生退款不撤销、不重复，旧单不变', { entry: rollbackRes.data.entry.id });

    // 恢复派发
    const resume = await call(app.baseUrl, 'POST', '/v1/demo/control/workers', {
      token: admin.token,
      body: { autoRefund: true },
    });
    assert.equal(resume.status, 200);
    assert.equal(resume.data.workerConfig.autoRefund, true);
    evidence.rollback.resume = resume.data;

    // 回退后新申请恢复 168h：把时钟拨到签收后 200h，用 BUYER-2 的开放订单行申请，应被拒绝
    const resetClock = await call(app.baseUrl, 'POST', '/v1/demo/control/clock/reset', {
      token: admin.token,
      body: { iso: new Date(baseMs + 200 * HOUR_MS).toISOString() },
    });
    assert.equal(resetClock.status, 200);
    const reject200AfterRollback = await submitReturn(app.baseUrl, buyer2.token, 'OL-BUYER2-001', 'ROLE6-ROLLBACK-200H');
    assert.equal(reject200AfterRollback.status, 'REJECTED');
    assert.equal(reject200AfterRollback.eligibilityReasonCode, 'OUT_OF_WINDOW');
    const reject200AfterRollbackTrace = pickOrderView(await traceOf(app.baseUrl, admin.token, reject200AfterRollback.returnId));
    assert.equal(reject200AfterRollbackTrace.policyVersion, '1.0.0');
    assert.equal(reject200AfterRollbackTrace.eligibilityPolicyVersion, 'RET-ELIG-1.0.0');
    assert.equal(reject200AfterRollbackTrace.eligibilityReasonCode, 'OUT_OF_WINDOW');
    evidence.rollback.v10Reject200hAfterRollback = {
      nowIso: resetClock.data.nowIso,
      orderLineId: 'OL-BUYER2-001',
      elapsedHours: 200,
      returnId: reject200AfterRollback.returnId,
      result: reject200AfterRollbackTrace,
    };
    logStep('回退后新申请恢复 168h：200h 新申请被拒绝（OUT_OF_WINDOW）', { returnId: reject200AfterRollback.returnId });

    if (browser) {
      await demoConsoleShot(browser, app.baseUrl, {
        file: '06-rollback-v1.0-refunded-old-order.png',
        traceId: refundedV11.returnId,
        expectTexts: ['v1.0.0', '168 小时', 'REFUNDED'],
      });
      await buyerShot(browser, app.baseUrl, {
        file: '07-rollback-buyer-progress-old-refunded.png',
        returnId: refundedV11.returnId,
        expectTexts: ['退款已完成', '渠道已确认退款', '策略版本', 'v1.1.0'],
      });
    }

    /* ============ 7. 回退暂停/核对/恢复演练（verify/rollback.cjs） ============ */
    const rollbackDrill = await drill();
    assert.equal(rollbackDrill.resumed, true);
    assert.equal(rollbackDrill.refunds, 1);
    evidence.rollbackDrill = rollbackDrill;
    logStep('rollback.cjs 演练通过：暂停派发→核对在途流水→恢复', rollbackDrill);

    /* ============ 8. 持久化重启验证（角色 4 的 RET_DATA_FILE） ============ */
    const beforeRestart = {
      policy: await getPolicy(app.baseUrl, admin.token),
      waitOrder: pickOrderView(await traceOf(app.baseUrl, admin.token, waitId)),
      paidOrder: pickOrderView(await traceOf(app.baseUrl, admin.token, paidId)),
      v11RefundedOrder: pickOrderView(await traceOf(app.baseUrl, admin.token, refundedV11.returnId)),
    };
    await app.close();

    let restarted = await createRetServer({
      port: 0,
      host: '127.0.0.1',
      demoControls: true,
      dataFile: DATA_FILE,
      logger: null,
    });
    app = restarted;
    const admin2 = await login(app.baseUrl, 'DEMO-ADMIN');
    const afterRestartPolicy = await getPolicy(app.baseUrl, admin2.token);
    assert.equal(afterRestartPolicy.activeVersion, '1.0.0', '重启后策略版本应恢复为 v1.0.0');
    assert.equal(afterRestartPolicy.history.length, beforeRestart.policy.history.length, '重启后策略变更历史应保留');
    const waitAfterRestart = pickOrderView(await traceOf(app.baseUrl, admin2.token, waitId));
    const paidAfterRestart = pickOrderView(await traceOf(app.baseUrl, admin2.token, paidId));
    const v11AfterRestart = pickOrderView(await traceOf(app.baseUrl, admin2.token, refundedV11.returnId));
    assert.equal(stable(waitAfterRestart), stable(beforeRestart.waitOrder), '重启后待验货单应不丢');
    assert.equal(stable(paidAfterRestart), stable(beforeRestart.paidOrder), '重启后已退款单应不丢、不重复退款');
    assert.equal(stable(v11AfterRestart), stable(beforeRestart.v11RefundedOrder), '重启后 v1.1 已退款单应不丢、不重复退款');
    assert.equal(v11AfterRestart.calls.refund, 1);
    evidence.restart = {
      dataFile: DATA_FILE,
      persistedPolicyHistory: afterRestartPolicy.history.length,
      policyAfterRestart: { activeVersion: afterRestartPolicy.activeVersion, returnWindowHours: afterRestartPolicy.active.returnWindowHours },
      ordersAfterRestart: {
        waitOrder: waitAfterRestart,
        paidOrder: paidAfterRestart,
        v11RefundedOrder: v11AfterRestart,
      },
      noOrdersLost: true,
      noDuplicateRefund: true,
    };
    logStep('RET_DATA_FILE 重启验证：策略版本与全部订单、流水保留，无重复退款', { dataFile: DATA_FILE });
    await app.close();
    app = null;

    evidence.verdict = 'PASS';
    evidence.screenshotsManifest = evidence.screenshots;
  } finally {
    try {
      if (browser) await browser.close();
    } catch { /* noop */ }
    try {
      if (app) await app.close();
    } catch { /* noop */ }
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
  }

  console.log(`\n[role6] 证据已写入: ${EVIDENCE_FILE}`);
  console.log(`[role6] 截图 ${evidence.screenshots.length} 张: ${EVIDENCE_DIR}`);
  console.log(`[role6] verdict = ${evidence.verdict}`);
}

main().catch((err) => {
  console.error('[role6] 演示失败:', err);
  process.exitCode = 1;
});
