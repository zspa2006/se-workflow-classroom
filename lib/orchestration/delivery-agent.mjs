import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { IsolatedWorkspaceExecutor } from '../runtime/workspace-executor.mjs';
import { verifyLoadEvidence } from '../runtime/load-evidence.mjs';
import { runNodeTestSuite } from '../runtime/verification-runner.mjs';

const FORBIDDEN_PACK_PATTERNS = [
  /(^|\/)\.env(?!\.example$)(?:\..*)?$/i,
  /(^|\/)id_rsa$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.browser-profile(\/|$)/i,
];

const SECRET_CONTENT_PATTERNS = [
  /\bsk-[A-Za-z0-9]{24,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgho_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

// 零依赖 CRC32 表（用于纯 JS 跨平台 ZIP 打包与解包）
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 纯 JS 零依赖 ZIP 打包（支持 Deflate 压缩，Windows/macOS/Linux 通用）。
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { path, data } of entries) {
    const nameBuf = Buffer.from(path.replaceAll('\\', '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const compBuf = deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(8, 8);      // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * 纯 JS 零依赖 ZIP 解包到目标干净目录（带路径穿越检查）。
 */
export async function extractZipBuffer(zipBuf, destDir) {
  await mkdir(destDir, { recursive: true });
  const extracted = [];
  let pos = 0;

  while (pos + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(pos);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(pos + 8);
    const compSize = zipBuf.readUInt32LE(pos + 18);
    const nameLen = zipBuf.readUInt16LE(pos + 26);
    const extraLen = zipBuf.readUInt16LE(pos + 28);
    const name = zipBuf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    pos = dataStart + compSize;

    if (name.includes('..') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
      throw new Error(`ZIP 内存在非法路径：${name}`);
    }
    if (name.endsWith('/')) continue;
    const raw = method === 0 ? compData : method === 8 ? inflateRawSync(compData) : (() => {
      throw new Error(`不支持的 ZIP 压缩算法：${method}`);
    })();
    const outPath = resolve(destDir, name);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, raw);
    extracted.push({ path: name, bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex') });
  }
  return extracted;
}

/**
 * 扫描并阻止将真实密钥或私密配置文件打入交付包。
 */
export function assertCleanForPackaging(relPath, content) {
  for (const re of FORBIDDEN_PACK_PATTERNS) {
    if (re.test(relPath)) throw new Error(`禁止打包敏感或构建产物路径：${relPath}`);
  }
  if (typeof content === 'string') {
    for (const re of SECRET_CONTENT_PATTERNS) {
      if (re.test(content)) throw new Error(`检测到疑似真实密钥或私钥内容，禁止打包：${relPath}`);
    }
  }
}

/**
 * 生成标准交付文档（环境变量示例、一键启动脚本、部署说明、API 文档、验收矩阵、缺陷报告与最终报告）。
 */
export async function generateDeliveryDocs(executor, {
  frozenContract,
  testMatrix,
  testSuites,
  visualResult,
  loadResult = null,
  defectLedger,
  reworkEvents,
  budgetSnapshot,
  entryServerFile,
  succeeded,
  failureContext = null,
}) {
  const project = frozenContract.project;
  const startCmd = entryServerFile ? `node ${entryServerFile}` : 'npm start';

  const envExample = [
    '# 运行环境示例（请勿提交真实密钥）',
    'PORT=3000',
    'HOST=127.0.0.1',
    'NODE_ENV=production',
    '',
  ].join('\n');

  const startWin = [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    'if not defined PORT set PORT=3000',
    'echo Starting ' + project + ' on http://127.0.0.1:%PORT% ...',
    startCmd,
    '',
  ].join('\r\n');

  const startSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'cd -- "$(dirname -- "$0")"',
    'export PORT="${PORT:-3000}"',
    'echo "Starting ' + project + ' on http://127.0.0.1:${PORT} ..."',
    startCmd,
    '',
  ].join('\n');

  const deployMd = [
    `# ${project} · 本地部署与运行说明`,
    '',
    '## 环境要求',
    '- Node.js >= 22',
    '',
    '## 快速启动',
    '1. 复制 `.env.example` 为 `.env`（如需自定义端口）。',
    '2. 若 `package.json` 包含第三方依赖，先执行 `npm install`。',
    `3. Windows 双击 \`start-local.cmd\`，macOS/Linux 执行 \`bash start-local.sh\`，或直接运行 \`${startCmd}\`。`,
    '4. 运行自动化测试 `npm test`。测试使用包内浏览器证据，长时间压测单独执行。',
    ...(loadResult ? ['5. [压测报告](docs/load-report.json) 与 [脱敏请求样本](evidence/load-samples.json) 由实测生成，同一用户的重复请求沿用同一份输入。'] : []),
    '',
  ].join('\n');

  const apiLines = [`# ${project} · API 与契约文档（v${frozenContract.version}）`, '', `契约摘要：\`${frozenContract.digest}\``, ''];
  if (frozenContract.apis?.length) {
    apiLines.push('## HTTP 接口', '');
    for (const api of frozenContract.apis) {
      apiLines.push(`- \`${api.method} ${api.path}\`（所属模块：${api.moduleId}）`);
    }
    apiLines.push('');
  }
  if (frozenContract.stateMachines?.length) {
    apiLines.push('## 状态机', '');
    for (const sm of frozenContract.stateMachines) apiLines.push(`- ${sm.raw}`);
    apiLines.push('');
  }
  if (frozenContract.technicalDecisions?.length) {
    apiLines.push('## 冻结技术约束', '');
    for (const td of frozenContract.technicalDecisions) {
      apiLines.push(`- **${td.id}**：${td.rule}（依据：${td.basis}）`);
    }
    apiLines.push('');
  }

  // Package the exact successful test logs and screenshots referred to by
  // the matrix. Only the orchestrator's evidence directory is eligible.
  const runRoot = dirname(executor.rootDir);
  const redactPaths = text => text.replaceAll(process.execPath, 'node')
    .replaceAll(pathToFileURL(runRoot).href, '.')
    .replaceAll(runRoot.replaceAll('\\', '\\\\'), '.')
    .replaceAll(runRoot, '.');
  if (succeeded) {
    const evidenceSources = [...testSuites.map(s => s.evidencePath), ...(visualResult?.screenshots ?? [])];
    for (const source of evidenceSources.filter(Boolean)) {
      if (dirname(source) !== join(runRoot, 'evidence')) throw new Error('验收证据来源不在当前运行目录内');
      const path = 'evidence/' + basename(source);
      if (source.endsWith('.tap')) {
        const text = redactPaths(await readFile(source, 'utf8'));
        assertCleanForPackaging(path, text);
        await executor.writeFileSafe(path, text, { ownerTaskId: 'delivery' });
      } else if (source.endsWith('.png')) {
        await executor.writeFileSafe(path, await readFile(source), { ownerTaskId: 'delivery', binary: true });
      }
    }
  }

  const matrixLines = [
    `# ${project} · 需求与验收标准覆盖矩阵`,
    '',
    '| 编号 | 所属模块 | 验收标准 | 状态 | 关联用例数 | 证据路径 |',
    '|---|---|---|---|---|---|',
    ...testMatrix.map(row =>
      `| ${row.acId} | ${row.moduleId} | ${row.criterion.replaceAll('|', '\\|')} | ${row.status} | ${row.matchedCases?.length ?? 0} | ${(row.evidenceRefs ?? []).map(ref => '../evidence/' + basename(ref)).join('<br>') || '-'} |`),
    '',
  ];

  const defectSnap = defectLedger.snapshot();
  const defectLines = [
    `# ${project} · 缺陷核销与返工记录`,
    '',
    `总缺陷：${defectSnap.items.length}，已关闭：${defectSnap.items.filter(i => i.status === 'closed').length}，未关闭：${defectSnap.items.filter(i => i.status !== 'closed').length}`,
    '',
    '| 缺陷编号 | 类型 | 责任角色 | 关联需求 | 状态 | 重试 | 描述 |',
    '|---|---|---|---|---|---|---|',
    ...defectSnap.items.map(d =>
      `| ${d.defect_id} | ${d.defect_type} | ${d.owner_agent} | ${(d.requirement_ids ?? []).join(', ') || '-'} | ${d.status} | ${d.retry_count} | ${redactPaths(d.description).replaceAll('\n', '<br>').replaceAll('|', '\\|')} |`),
    '',
    `## 返工与升级事件（共 ${reworkEvents.length} 条）`,
    '',
    ...reworkEvents.map(e => `- [${e.at}] ${e.taskId} · ${e.tierLabel || ''} · ${e.action}：${e.reason || e.note || ''}`),
    '',
  ];

  const totalTests = testSuites.reduce((s, r) => s + (r.total || 0), 0);
  const passedTests = testSuites.reduce((s, r) => s + (r.passed || 0), 0);
  const failedTests = testSuites.reduce((s, r) => s + (r.failed || 0), 0);
  const passedAc = testMatrix.filter(r => r.status === 'passed').length;

  const finalLines = succeeded
    ? [
        `# ${project} · 最终验收报告（PASSED）`,
        '',
        `- 结论：**通过（可交付）**`,
        `- 冻结契约版本：v${frozenContract.version}（\`${frozenContract.digest.slice(0, 16)}\`）`,
        `- 自动化测试：${passedTests}/${totalTests} 通过（失败 ${failedTests}）`,
        `- 验收标准覆盖：${passedAc}/${testMatrix.length} 项通过`,
        `- 视觉双视口检查：${visualResult?.status ?? 'not_executed'}`,
        ...(loadResult ? ['- 压测 ' + loadResult.clients + ' 个并发用户，' + loadResult.requests +
          ' 次请求，P95 ' + loadResult.observedP95Ms + ' ms，目标 ≤ ' + loadResult.p95Ms +
          ' ms，单次超过目标 ' + loadResult.audit.aboveTarget + ' 次。'] : []),
        `- 累计模型调用：${budgetSnapshot.totalUsage.calls} 次，估算费用 ¥${budgetSnapshot.totalCostYuan}`,
        '',
      ]
    : [
        `# ${project} · 失败与阻塞报告（FAILED）`,
        '',
        `- 结论：**未通过（禁止交付）**`,
        `- 最后成功阶段：${failureContext?.lastSucceededStage || '无'}`,
        `- 阻塞原因：${failureContext?.reason || '存在未通过或未执行的验收项'}`,
        `- 恢复点：${failureContext?.recoveryPoint || '可修复阻塞项后从当前断点继续'}`,
        `- 未通过/未执行验收项：${testMatrix.filter(r => r.status !== 'passed').map(r => `${r.acId}(${r.status})`).join('、') || '无'}`,
        `- 自动化测试：${passedTests}/${totalTests} 通过（失败 ${failedTests}）`,
        `- 累计模型调用：${budgetSnapshot.totalUsage.calls} 次，估算费用 ¥${budgetSnapshot.totalCostYuan}`,
        '',
      ];

  const docs = [
    ['.env.example', envExample],
    ['start-local.cmd', startWin],
    ['start-local.sh', startSh],
    ['DEPLOY.md', deployMd],
    ['docs/API.md', apiLines.join('\n')],
    ['docs/ACCEPTANCE-MATRIX.md', matrixLines.join('\n')],
    ['docs/DEFECT-REPORT.md', defectLines.join('\n')],
    ['docs/FINAL-REPORT.md', finalLines.join('\n')],
  ];

  for (const [path, content] of docs) {
    await executor.writeFileSafe(path, content, { ownerTaskId: 'delivery' });
  }
  return docs.map(([p]) => p);
}

/**
 * 打包脱敏 ZIP 交付包，并在全新干净临时目录中解包、重跑测试、冷启服务与探活验证。
 */
export async function packageAndVerifyCleanDelivery({
  executor,
  archivePath,
  entryServerFile = null,
  healthPath = '/',
  testFiles = [],
  expectedCases = [],
  loadEvidence = null,
}) {
  const allFiles = await executor.listFiles();
  const entries = [];
  const manifestFiles = [];

  for (const relPath of allFiles) {
    if (FORBIDDEN_PACK_PATTERNS.some(re => re.test(relPath))) continue;
    const raw = await readFile(executor.resolveSafePath(relPath).fullPath);
    const isText = /\.(?:m?js|cjs|ts|json|md|txt|tap|html|css|yml|yaml|cmd|sh|env\.example)$/i.test(relPath);
    assertCleanForPackaging(relPath, isText ? raw.toString('utf8') : null);
    const hash = createHash('sha256').update(raw).digest('hex');
    entries.push({ path: relPath, data: raw });
    manifestFiles.push({ path: relPath, bytes: raw.length, sha256: hash });
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    fileCount: manifestFiles.length,
    files: manifestFiles,
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  entries.push({ path: 'delivery-manifest.json', data: manifestBuf });

  const zipBuf = buildZipBuffer(entries);
  await mkdir(dirname(archivePath), { recursive: true });
  const archiveSha256 = createHash('sha256').update(zipBuf).digest('hex');

  // 干净隔离环境解包冷启复验
  const cleanDir = await mkdtemp(join(tmpdir(), 'se-workflow-clean-verify-'));
  const cleanExecutor = new IsolatedWorkspaceExecutor({ rootDir: cleanDir });
  const verification = {
    archivePath,
    archiveSha256,
    fileCount: manifestFiles.length,
    cleanDir,
    manifestValid: false,
    testsPassed: false,
    coldStartPassed: false,
    healthStatus: null,
    errors: [],
  };

  try {
    const unpacked = await extractZipBuffer(zipBuf, cleanDir);
    const byPath = new Map(unpacked.map(u => [u.path, u]));
    for (const mf of manifestFiles) {
      const actual = byPath.get(mf.path);
      if (!actual || actual.sha256 !== mf.sha256 || actual.bytes !== mf.bytes) {
        verification.errors.push(`解包校验不一致：${mf.path}`);
      }
    }
    verification.manifestValid = verification.errors.length === 0;

    // 若存在 package.json 且声明了非空 dependencies，先在干净环境安装依赖
    const pkgPath = join(cleanDir, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const installRes = await cleanExecutor.runCommand(npmBin, ['install', '--no-audit', '--no-fund'], { timeoutMs: 120000 });
        if (installRes.exitCode !== 0) {
          verification.errors.push(`干净环境 npm install 失败：${installRes.stderr.slice(0, 300)}`);
        }
      }
    }

    // Verify the actual unpacked files, not just the source workspace.
    if (loadEvidence) {
      verification.loadAudit = await verifyLoadEvidence(cleanExecutor, loadEvidence.target, loadEvidence.report);
    }

    // 在干净环境重跑自动化测试
    if (testFiles.length) {
      const testRes = await runNodeTestSuite(cleanExecutor, testFiles, { suiteName: 'clean-env', evidenceDir: dirname(archivePath) });
      verification.testsPassed = testRes.status === 'passed';
      verification.testSummary = { total: testRes.total, passed: testRes.passed, failed: testRes.failed, exitCode: testRes.exitCode };
      if (!verification.testsPassed) {
        verification.errors.push(`干净环境测试未通过（passed=${testRes.passed}, failed=${testRes.failed}, exit=${testRes.exitCode}）`);
      } else if (expectedCases.length) {
        const actual = testRes.cases.map(c => c.name).sort();
        const expected = [...expectedCases].sort();
        if (actual.length !== expected.length || expected.some((name, i) => name !== actual[i])) {
          verification.testsPassed = false;
          verification.errors.push(`干净环境用例清单与集成及回归不一致（预期 ${expected.length}，实际 ${actual.length}）`);
        }
      }
    } else {
      verification.errors.push('干净环境未提供待复验测试');
    }

    if (loadEvidence) await verifyLoadEvidence(cleanExecutor, loadEvidence.target, loadEvidence.report);
    // 在干净环境冷启服务并探活
    if (entryServerFile && existsSync(join(cleanDir, entryServerFile))) {
      const srv = await cleanExecutor.startServer({
        name: 'clean-cold-start',
        entryFile: entryServerFile,
        healthPath,
        timeoutMs: 15000,
      });
      verification.coldStartPassed = srv.healthStatus >= 200 && srv.healthStatus < 400;
      verification.healthStatus = srv.healthStatus;
      await cleanExecutor.stopServer('clean-cold-start');
      if (!verification.coldStartPassed) {
        verification.errors.push(`干净环境冷启探活返回异常状态码：${srv.healthStatus}`);
      }
    } else {
      verification.errors.push('缺少冷启入口文件');
    }
  } catch (err) {
    verification.errors.push(err.message);
  } finally {
    await cleanExecutor.stopAllServers();
    await rm(cleanDir, { recursive: true, force: true }).catch(() => {});
  }

  verification.passed =
    verification.manifestValid &&
    verification.testsPassed &&
    verification.coldStartPassed &&
    verification.errors.length === 0;

  // A failed candidate must never appear at the path offered for download.
  if (verification.passed) await writeFile(archivePath, zipBuf);
  return verification;
}
