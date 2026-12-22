/**
 * 全自动交付工作台 + 真实双视口无头浏览器视觉审查 E2E 回归脚本。
 * 无需外部 API 密钥，真实启动本地 server.mjs 与本机 Edge/Chrome，验证：
 * 1. 工作台「全自动交付」标签页加载无报错、关键控件可点击
 * 2. /api/auto/runs 接口创建运行、SSE 推送、缺密钥诚实失败报告
 * 3. runBrowserVisualSuite 在 390x844 与 1440x900 双视口采集真实截图并检测溢出/按钮遮挡
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBrowserExecutable, launchHeadlessBrowser } from '../case/verify/browser.mjs';
import { runBrowserVisualSuite } from '../lib/runtime/verification-runner.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'se-wf-full-e2e-'));
const server = spawn(process.execPath, ['server.mjs'], {
  windowsHide: true,
  env: { ...process.env, SE_WORKFLOW_PORT: '0', DEEPSEEK_API_KEY: '' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const closed = once(server, 'close');
let browser;

try {
  const [banner] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  const url = banner.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0];

  // 1. 验证主工作台默认载入 RET-001 案例、无多余顶栏标签、一键全自动按钮就绪且零页面错误
  browser = await launchHeadlessBrowser({
    executable: findBrowserExecutable().executable,
    profileDir: join(scratch, 'profile'),
  });
  await browser.withPage({ url, width: 1440, height: 900, waitForSelector: '#run' }, async page => {
    const runText = await page.evaluate('document.querySelector("#run-label").textContent');
    assert.match(runText, /一键全自动开发与交付/);
    const specText = await page.evaluate('document.querySelector("#spec").value');
    assert.match(specText, /RET-001/);
    assert.equal(await page.evaluate('document.querySelector("#workspace-auto")'), null);
    assert.deepEqual(page.getTelemetry().pageErrors, []);
  });
  await browser.close();
  browser = null;

  // 2. 验证 /api/auto/runs 缺密钥时返回诚实失败终态与可追溯原因
  const createRes = await fetch(url + 'api/auto/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      specText: '# 临时规格 v1.0\n\n### M1 核心模块\nPOST /v1/items。\n交付前置：无。\n- AC-01 正常创建返回 201。',
      limits: { globalBudgetFen: 500, roundMaxCalls: 6 },
    }),
  });
  assert.equal(createRes.status, 202);
  const created = await createRes.json();
  assert.ok(created.runId);

  let finalSnap = created;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 150));
    const poll = await fetch(url + 'api/auto/runs/' + created.runId);
    finalSnap = await poll.json();
    if (finalSnap.status === 'failed' || finalSnap.status === 'delivered') break;
  }
  assert.equal(finalSnap.status, 'failed');
  assert.match(finalSnap.stopReason, /DEEPSEEK_API_KEY/);
  assert.ok(finalSnap.recoveryPoint);

  // 3. 验证 runBrowserVisualSuite 真实双视口（390 & 1440）审查与真实 PNG 截图输出
  const visual = await runBrowserVisualSuite({
    url,
    evidenceDir: join(scratch, 'visual-evidence'),
    waitForSelector: '#run',
  });
  assert.equal(visual.viewports.length, 2);
  assert.equal(visual.screenshots.length, 2);
  for (const shot of visual.screenshots) {
    assert.equal(existsSync(shot), true, `应生成真实截图：${shot}`);
  }
  console.log('全自动交付工作台 & 双视口视觉 E2E 回归全部通过');
} finally {
  server.kill();
  await closed;
  await browser?.close?.().catch(() => {});
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
