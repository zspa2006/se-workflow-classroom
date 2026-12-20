/*
 * 6 号干净目录启动验证：把 deploy/ret-001-v1.0 复制到全新目录（不含 evidence / 运行态数据），
 * 用 start.mjs 启动（RET_PORT=0 随机端口），验证 v1.0 基线可独立启动并提供服务。
 *
 * 运行：node scripts/role6-clean-start.mjs
 * 输出：docs/ret001-6号/evidence/clean-dir-start.json
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..');
const EVIDENCE_DIR = path.resolve(REPO_ROOT, 'docs', 'ret001-6号', 'evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const cleanRoot = path.join(os.tmpdir(), `ret001-role6-clean-${stamp}`);
const appCopy = path.join(cleanRoot, 'ret-001');
fs.mkdirSync(cleanRoot, { recursive: true });
fs.cpSync(APP_DIR, appCopy, {
  recursive: true,
  filter: (src) => {
    const rel = path.relative(APP_DIR, src).split(path.sep).join('/');
    if (!rel) return true;
    if (rel === 'evidence' || rel.startsWith('evidence/')) return false;
    if (rel === 'node_modules' || rel.startsWith('node_modules/')) return true; // 启动包自带依赖，免联网安装
    return true;
  },
});

const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  sourceDir: APP_DIR,
  cleanDir: appCopy,
  command: 'node start.mjs（环境变量 RET_PORT=0、DEMO_CONTROLS=1）',
  checks: {},
  verdict: 'FAIL',
};

function stillAlive(child) {
  return child.exitCode === null && !child.killed;
}

const child = spawn(process.execPath, ['start.mjs'], {
  cwd: appCopy,
  env: { ...process.env, RET_PORT: '0', DEMO_CONTROLS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => { stdout += d.toString(); });
child.stderr.on('data', (d) => { stderr += d.toString(); });

const baseUrl = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`启动超时。stdout=${stdout}\nstderr=${stderr}`)), 20000);
  const check = () => {
    const m = /RET-001 联调服务: (http:\/\/[^\s]+)/.exec(stdout);
    if (m) {
      clearTimeout(timer);
      resolve(m[1].replace(/\/$/, ''));
      return true;
    }
    if (child.exitCode !== null) {
      clearTimeout(timer);
      reject(new Error(`服务提前退出 code=${child.exitCode}。stdout=${stdout}\nstderr=${stderr}`));
      return true;
    }
    return false;
  };
  child.stdout.on('data', check);
  child.stderr.on('data', check);
  check();
});

async function call(method, pathname, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(baseUrl + pathname, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: res.status, data };
}

try {
  const health = await call('GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  report.checks.health = health.data;

  const rootPage = await fetch(`${baseUrl}/`);
  assert.equal(rootPage.status, 200);
  const html = await rootPage.text();
  assert.ok(html.includes('RET-001 退货与退款工作流'), '首页 HTML 不含应用标题');
  report.checks.rootPage = { status: rootPage.status, title: 'RET-001 退货与退款工作流', bytes: html.length };

  const accounts = await call('GET', '/v1/demo/accounts');
  assert.equal(accounts.status, 200);
  const ids = accounts.data.accounts.map((a) => a.userId);
  assert.ok(ids.includes('BUYER-1') && ids.includes('WH-1') && ids.includes('DEMO-ADMIN'), `账号列表异常: ${ids.join(',')}`);
  report.checks.accounts = ids;

  const login = await call('POST', '/v1/demo/session', { body: { accountId: 'DEMO-ADMIN' } });
  assert.equal(login.status, 200);
  const token = login.data.token;

  const policy = await call('GET', '/v1/demo/control/policy', { token });
  assert.equal(policy.status, 200);
  assert.equal(policy.data.activeVersion, '1.0.0');
  assert.equal(policy.data.active.returnWindowHours, 168);
  report.checks.policy = { activeVersion: policy.data.activeVersion, active: policy.data.active };

  const state = await call('GET', '/v1/demo/control/state', { token });
  assert.equal(state.status, 200);
  assert.ok(state.data.aliases['SEED-WAIT'] && state.data.aliases['SEED-PAID'], '缺少种子单号');
  report.checks.seedAliases = { 'SEED-WAIT': state.data.aliases['SEED-WAIT'], 'SEED-PAID': state.data.aliases['SEED-PAID'] };
  report.checks.returnCount = state.data.returnCount;

  const waitTrace = await call('GET', `/v1/demo/control/trace/${state.data.aliases['SEED-WAIT']}`, { token });
  assert.equal(waitTrace.status, 200);
  assert.equal(waitTrace.data.returnRecord.status, 'WAIT_INSPECTION');
  const paidTrace = await call('GET', `/v1/demo/control/trace/${state.data.aliases['SEED-PAID']}`, { token });
  assert.equal(paidTrace.status, 200);
  assert.equal(paidTrace.data.returnRecord.status, 'REFUNDED');
  report.checks.baselineOrders = {
    wait: { returnId: waitTrace.data.returnRecord.returnId, status: waitTrace.data.returnRecord.status, version: waitTrace.data.returnRecord.version, policyVersion: waitTrace.data.returnRecord.policyVersion },
    paid: { returnId: paidTrace.data.returnRecord.returnId, status: paidTrace.data.returnRecord.status, version: paidTrace.data.returnRecord.version, policyVersion: paidTrace.data.returnRecord.policyVersion, providerRef: paidTrace.data.returnRecord.providerRef },
  };

  report.startedBaseUrl = baseUrl;
  report.verdict = 'PASS';
} finally {
  try { if (stillAlive(child)) child.kill(); } catch { /* noop */ }
  report.stdout = stdout.trim();
  report.stderr = stderr.trim();
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'clean-dir-start.json'), JSON.stringify(report, null, 2));
}

console.log(`[role6] 干净目录启动验证: ${report.verdict}（${appCopy}）`);
console.log(`[role6] 证据: ${path.join(EVIDENCE_DIR, 'clean-dir-start.json')}`);
if (report.verdict !== 'PASS') process.exitCode = 1;
