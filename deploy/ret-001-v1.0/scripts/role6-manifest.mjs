/*
 * 6 号版本清单：记录部署目录文件 sha256、来源版本、6 号改动文件、入口与端口、策略版本。
 * 运行：node scripts/role6-manifest.mjs
 * 输出：docs/ret001-6号/版本清单.json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(APP_DIR, '..', '..');
const OUT_FILE = path.resolve(REPO_ROOT, 'docs', 'ret001-6号', '版本清单.json');
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const EXCLUDE_PREFIXES = ['node_modules', 'evidence', '.git'];
const ROLE6_MODIFIED = [
  ['src/contracts/policyRegistry.js', '新增：策略版本表（1.0.0→168h、1.1.0→240h）'],
  ['src/return_eligibility_evaluator.js', '资格判定支持按退货单冻结的 policyVersion 取窗口'],
  ['src/application/eligibilityCheckConsumer.js', '消费事件时按 record.policyVersion 评估'],
  ['src/application/returnApplicationService.js', '申请受理时冻结当时生效的 policyVersion'],
  ['src/api/httpReturnApplicationHandler.js', '创建申请处理器注入当前生效策略版本'],
  ['src/api/returnView.js', '买家视图返回 policyVersion / eligibilityPolicyVersion'],
  ['src/server/appServer.js', '策略热切换/回退/在途核对接口、状态与持久化接线'],
  ['src/server/storePersistence.js', '快照序列化/恢复策略版本与切换历史'],
  ['src/ui/DemoConsole.jsx', '演示控制台新增策略版本面板（切换/回退/历史）'],
  ['src/ui/BuyerProgressPage.jsx', '买家进度页显示策略版本'],
  ['src/ui/httpApi.js', '新增策略查询/切换/回退/在途接口客户端'],
  ['scripts/role6-policy-demo.mjs', '新增：6 号切换/回退/重启演示与截图脚本'],
  ['scripts/role6-clean-start.mjs', '新增：干净目录启动验证脚本'],
  ['scripts/role6-manifest.mjs', '新增：本清单生成脚本'],
];

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (EXCLUDE_PREFIXES.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

const files = walk(APP_DIR)
  .sort()
  .map((rel) => {
    const full = path.join(APP_DIR, rel);
    const stat = fs.statSync(full);
    return { path: rel, bytes: stat.size, sha256: sha256(full) };
  });

const modifiedMap = new Map(ROLE6_MODIFIED);
const manifest = {
  generatedAt: new Date().toISOString(),
  deliverable: 'RET-001 6号部署、版本切换、恢复与现场汇报',
  runtime: {
    node: process.version,
    nodeRequirement: '>=24（支持 --permission，本机 v24.19.0 验证）',
    browser: 'Microsoft Edge 或 Google Chrome（本机均已安装；可用 VERIFY_BROWSER_PATH 指定）',
    platform: `${process.platform} ${process.arch}`,
  },
  source: {
    deployBase: '3号本轮交付目录（runId c01655ec-ab17-4962-afb1-10cd06ed5b9b）+ 4号联调交付',
    role2Role4Branch: 'origin/feat/ret001-role2-router @ 4a7de569efd34d4de93a6f376ff49f0427e813b0',
    role4Commit: '8bc224a3ae8f2953a217fe93278cb7178af40007',
    role5AcceptanceCommit: 'd7034eb16272f2ffbba68d1a0789f1c26e8511e4',
    mainAtHandoff: 'a3af08be0c98437910511288ab339b8a3c629f61',
    role5Report: 'acceptance/ret-001-v1.0/交接给6号.md（判定可发布，12/12 AC、P95 9.26ms）',
    role2Approval: 'docs/ret001-6号/approvals/给6号-审批决定.json（来源 docs/ret001-2号/给6号-审批决定.json @ origin/feat/ret001-role2-router；CR2 批准 v1.0→v1.1，新申请 240h；CR1 驳回保持 168h）',
    role4Handoff: 'docs/ret001-6号/approvals/4号联调交接与演示.md（来源 docs/ret001-4号/4号联调交接与演示.md @ origin/feat/ret001-role2-router）',
  },
  deployment: {
    directory: 'deploy/ret-001-v1.0（干净部署目录，单独副本，不改动 3/4/5 号原件）',
    workbench: {
      entry: 'Start.cmd / Start-Auto.cmd（根目录）',
      url: 'http://127.0.0.1:8766/（Start-Auto.cmd）；Start.cmd 使用默认 8765',
      stop: '在运行窗口按 Ctrl+C 或关闭窗口',
    },
    returnApp: {
      entry: 'Start-Return.cmd（根目录）→ deploy/ret-001-v1.0/Start-App.cmd',
      command: 'cd deploy/ret-001-v1.0 && npm ci && node start.mjs',
      url: 'http://127.0.0.1:8799/（RET_PORT 可覆盖，RET_HOST 默认 127.0.0.1）',
      stop: '在运行窗口按 Ctrl+C 或关闭窗口',
      persistence: 'RET_DATA_FILE=<json 路径> 开启原子落盘，重启不丢单',
      demoControls: 'DEMO_CONTROLS=1 默认开启（仅 DEMO_ADMIN 可调用 /v1/demo/control/*）；0 关闭',
    },
  },
  policies: {
    '1.0.0': { specVersion: 'v1.0', returnWindowHours: 168, eligibilityPolicyVersion: 'RET-ELIG-1.0.0' },
    '1.1.0': { specVersion: 'v1.1', returnWindowHours: 240, eligibilityPolicyVersion: 'RET-ELIG-1.1.0', approvalRef: 'CR-01 / CR2' },
  },
  role6ModifiedFiles: ROLE6_MODIFIED.map(([p, change]) => ({ path: p, change })),
  fileCount: files.length,
  files: files.map((f) => (modifiedMap.has(f.path) ? { ...f, role6: modifiedMap.get(f.path) } : f)),
  evidence: {
    demoJson: 'docs/ret001-6号/evidence/role6-evidence.json',
    screenshotsDir: 'docs/ret001-6号/evidence/（01~07 截图 + 演示回放.gif）',
    cleanStart: 'docs/ret001-6号/evidence/clean-dir-start.json',
  },
};

fs.writeFileSync(OUT_FILE, JSON.stringify(manifest, null, 2));
console.log(`[role6] 版本清单已写入: ${OUT_FILE}（${files.length} 个文件）`);
