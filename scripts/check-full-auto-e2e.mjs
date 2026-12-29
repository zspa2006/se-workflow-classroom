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
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBrowserExecutable, launchHeadlessBrowser } from '../case/verify/browser.mjs';
import { runBrowserVisualSuite } from '../lib/runtime/verification-runner.mjs';

const scratch = await mkdtemp(join(tmpdir(), 'se-wf-full-e2e-'));
// This fixture deliberately fails at review. Only model responses are stubbed:
// the SSE feed, on-disk write, child test process and browser are real.
function previewFixture() {
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url !== 'https://api.deepseek.com/chat/completions') return fetch(url, init);
    if (init.headers.Authorization !== 'Bearer preview-fixture') throw new Error('unexpected provider call');
    const task = JSON.parse(JSON.parse(init.body).messages[1].content).task_spec;
    if (!task && JSON.parse(init.body).response_format) return new Response(null, { status: 403 });
    await new Promise(resolve => setTimeout(resolve, 500));
    const files = task ? [
      { path: 'src/item.mjs', content: 'export const increment = x => x + 1;' },
      { path: 'src/item.test.mjs', content: "import test from 'node:test'; import assert from 'node:assert/strict'; import {increment} from './item.mjs'; test('AC-01 increment', () => assert.equal(increment(2), 3));" },
    ] : [{ path: 'src/contracts/shared.mjs', content: 'export const version = 1;' }];
    return Response.json({ choices: [{ message: { content: JSON.stringify({ files }) } }] });
  };
}
const server = spawn(process.execPath, ['--input-type=module', '-e',
  '(' + previewFixture.toString() + ')(); await import("./server.mjs")'], {
  windowsHide: true,
  env: { ...process.env, SE_WORKFLOW_PORT: '0', SE_WORKFLOW_RUNS_DIR: join(scratch, 'runs'), DEEPSEEK_API_KEY: '' },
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
    const source = await readFile(new URL('../spec/cases/ret-001/RET-001-v1.1.md', import.meta.url), 'utf8');
    const expected = source.replace(/\r\n?/g, '\n');
    const spec = () => page.evaluate('document.querySelector("#spec").value');
    const label = () => page.evaluate('document.querySelector("#example + .neu-select-trigger").innerText');
    const choose = version => page.evaluate(`(() => {
      const select = document.querySelector('#example').closest('.neu-select');
      select.querySelector('.neu-select-trigger').click();
      [...select.querySelectorAll('[role="option"]')].find(el => el.textContent.includes(${JSON.stringify(version)})).click();
    })()`);
    assert.match(await label(), /RET-001 v1\.1/);
    assert.equal(await spec(), expected);
    assert.ok(expected.length <= await page.evaluate('document.querySelector("#spec").maxLength'));
    await choose('RET-001 v1.0');
    assert.match(await spec(), /^# .*v1\.0/);
    await choose('RET-001 v1.1');
    assert.equal(await spec(), expected);
    assert.match(await label(), /RET-001 v1\.1/);
    assert.equal(await page.evaluate('document.querySelector("#workspace-auto")'), null);
    assert.deepEqual(page.getTelemetry().pageErrors, []);
  });
  const restore = (id, options = {}, origin = url.slice(0, -1)) => fetch(url + 'api/auto/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ specText: 'RET-001 v1.1 续跑请求必须先校验原检查点', resumeRunId: id, ...options }),
  });
  assert.equal((await restore('../run-01234567')).status, 400);
  assert.equal((await restore('run-01234567', {}, 'https://other.invalid')).status, 403);
  assert.equal((await restore('run-01234567')).status, 401);
  assert.equal((await restore('run-01234567', {apiKey:'preview-fixture'})).status, 409);
  assert.deepEqual((await (await fetch(url + 'api/auto/runs')).json()).runs, []);
  const sample = await fetch(url + 'api/auto/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'preview-fixture', specText: '# 预览回归\n\n### M1 数量\n提供自增函数。\n- AC-01 输入数字加一。' }),
  }).then(r => r.json());
  await browser.withPage({ url, width: 1440, height: 900, waitForSelector: '#auto-run-select option:checked' }, async page => {
    const select = 'document.querySelector("#auto-run-select")';
    await page.waitFor(`${select}.options.length > 1`);
    await page.evaluate(`${select}.value = "${sample.runId}"; ${select}.dispatchEvent(new Event('change'))`);
    await page.waitFor(`${select}.selectedOptions[0].textContent.includes("running")`);
    await page.waitFor(`${select}.selectedOptions[0].textContent.includes("预览回归 · failed")`);
    await page.waitForSelector('#node-T1');
    await page.evaluate('document.querySelector("#node-T1").click()');
    const preview = '#floating-inspector .workspace-preview';
    await page.waitForSelector(preview);
    assert.match(await page.evaluate(`document.querySelector('${preview}').innerText`), /自检 · 1\/1 · exit 0/);
    await page.evaluate(`document.querySelector('${preview} button').click()`);
    await page.waitFor('document.querySelector("#code-content").textContent.includes("export const increment")');
    await page.evaluate('document.querySelector("#close-code-btn").click()');
    await page.evaluate(`document.querySelector('[data-view="execution"]').click()`);
    await page.waitForSelector('#execution-T1 .workspace-preview');
    await page.evaluate('document.querySelector("#execution-T1 .workspace-preview button:last-child").click()');
    await page.waitFor('document.querySelector("#code-content").textContent.includes("increment(2)")');
    const denied = await fetch(url + 'api/auto/runs/' + sample.runId + '/source?task=T1&index=../../server.mjs');
    assert.equal(denied.status, 404);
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
  assert.equal(visual.status, 'passed', visual.reason || JSON.stringify(visual.viewports.map(v => ({
    width: v.width, actual: v.metrics.viewportWidth, overflow: v.metrics.overflowX,
    blocked: v.metrics.occludedButtons, errors: v.pageErrors, badResources: v.badResources,
  }))));
  assert.equal(visual.viewports.length, 2);
  assert.equal(visual.screenshots.length, 2);
  for (const shot of visual.screenshots) {
    assert.equal(existsSync(shot), true, `应生成真实截图：${shot}`);
  }
  // The second control starts below the fold. Only the mobile layout covers it.
  const belowFold = await runBrowserVisualSuite({
    url: 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <style>@media(max-width:500px){.banner{position:absolute;inset:0;background:black}}</style>
      <button>First</button><div style="height:150vh"></div>
      <div style="position:relative"><button>Last</button><div class="banner"></div></div>`),
    evidenceDir: join(scratch, 'below-fold'),
    interactiveCheck: async page => ({ ok: await page.evaluate('scrollY === 0') }),
  });
  assert.equal(belowFold.status, 'failed');
  const [mobile, desktop] = belowFold.viewports;
  assert.equal(mobile.metrics.viewportWidth, 390);
  assert.deepEqual(mobile.metrics.occludedButtons, [{ text: 'Last', blockedBy: 'DIV.banner' }]);
  assert.equal(mobile.interactiveResult.ok, true);
  assert.equal(desktop.status, 'passed');

  // A catch-all HTML response can look like a working page while the module
  // fails to load. Verify the response MIME and the missing stylesheet.
  const broken = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<button>Go</button><script type="module" src="/app.js"></script>');
  });
  await new Promise(resolve => broken.listen(0, '127.0.0.1', resolve));
  try {
    const result = await runBrowserVisualSuite({
      url: 'http://127.0.0.1:' + broken.address().port,
      publicFiles: ['public/app.js', 'public/styles.css'],
      evidenceDir: join(scratch, 'invalid-assets'),
      viewports: [{ name: 'desktop', width: 1440, height: 900 }],
    });
    assert.equal(result.status, 'failed');
    const bad = result.viewports[0].badResources;
    assert.ok(bad.some(r => r.pathname === '/app.js' && r.status === 200 && r.mimeType === 'text/html'));
    assert.ok(bad.some(r => r.pathname === '/styles.css' && r.reason));
  } finally {
    await new Promise(resolve => broken.close(resolve));
  }
  console.log('全自动交付工作台 & 双视口视觉 E2E 回归全部通过');
} finally {
  server.kill();
  await closed;
  await browser?.close?.().catch(() => {});
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
