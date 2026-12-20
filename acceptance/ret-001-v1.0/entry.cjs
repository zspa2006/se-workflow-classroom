'use strict';
/*
 * 5号独立验收入口（编排脚本）
 * 职责：
 *   1) 固定使用 Node24，指向本轮工程 workspace/ret-001（来源为 3号交付，见 evidence/sha256-verify.json）
 *   2) 运行本轮完整验收（含 20 用户 x 600 秒压测），原始证据落 workspace/ret-001/evidence/
 *   3) 归档证据、退出码、版本与运行编号到 acceptance/ret-001-v1.0/evidence/
 *   4) 驱动混合缺陷台账与 CR-01 脚本
 * 不修改任何业务源码；不混用旧样例。
 *
 * 用法：
 *   node entry.cjs --verify-full     # 运行本轮完整验收（含10分钟压测）
 *   node entry.cjs --archive         # 归档 workspace 证据到 acceptance evidence
 *   node entry.cjs --ledger          # 运行混合缺陷台账
 *   node entry.cjs --cr01            # 运行 CR-01 双窗口脚本
 *   node entry.cjs --all             # 依次执行（verify-full 需证据齐全）
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const WS = path.join(ROOT, 'workspace', 'ret-001');
const EV = path.join(ROOT, 'evidence');
const WSEV = path.join(WS, 'evidence');
const REPORTS = path.join(ROOT, 'reports');
fs.mkdirSync(EV, { recursive: true });
fs.mkdirSync(REPORTS, { recursive: true });

function runNode(args, cwd, label) {
  const started = new Date().toISOString();
  const res = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const finished = new Date().toISOString();
  const code = res.status;
  const log = (res.stdout || '') + (res.stderr || '');
  fs.writeFileSync(path.join(REPORTS, label + '.log'), `START=${started}\nCMD=node ${args.join(' ')}\n${log}\nEXITCODE=${code}\nEND=${finished}\n`);
  console.log(`[${label}] exit=${code} ${args.join(' ')}`);
  if (log.trim()) console.log(log.split('\n').slice(-8).join('\n'));
  return code;
}

function archive() {
  const files = [
    'results.tap', 'release.tap', 'release.json', 'summary.json',
    'chain.json', 'views.json', 'load.json', 'load-samples.json',
    'rollback.json', 'buyer390.png', 'buyer1440.png', 'service390.png', 'service1440.png',
  ];
  const copied = [];
  for (const f of files) {
    const src = path.join(WSEV, f);
    if (!fs.existsSync(src)) { console.warn('缺失证据:', f); continue; }
    fs.copyFileSync(src, path.join(EV, f));
    copied.push(f);
  }
  const meta = {
    archivedAt: new Date().toISOString(),
    source: 'workspace/ret-001/evidence (来源 3号本轮交付, runId c01655ec-ab17-4962-afb1-10cd06ed5b9b)',
    nodeVersion: process.version,
    files: copied,
    missing: files.filter(f => !copied.includes(f)),
  };
  fs.writeFileSync(path.join(EV, 'evidence-archive.json'), JSON.stringify(meta, null, 2));
  console.log('归档证据:', copied.length, '缺失:', meta.missing.length);
  return meta.missing.length ? 1 : 0;
}

function main() {
  const args = new Set(process.argv.slice(2));
  let code = 0;
  if (args.has('--verify-full')) code |= runNode(['verify/start.cjs', '--full'], WS, 'verify-full');
  if (args.has('--archive')) code |= archive();
  if (args.has('--ledger')) code |= runNode([path.join(ROOT, 'ledger.mjs')], ROOT, 'ledger');
  if (args.has('--cr01')) code |= runNode([path.join(ROOT, 'cr01-acceptance.cjs')], ROOT, 'cr01');
  if (!args.size) {
    console.log('用法: node entry.cjs --verify-full|--archive|--ledger|--cr01|--all');
    console.log('本轮工程:', WS);
    console.log('证据目录:', EV);
  }
  process.exitCode = code ? 1 : 0;
}
main();
