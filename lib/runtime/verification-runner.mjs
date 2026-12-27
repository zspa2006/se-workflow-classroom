import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBrowserExecutable, launchHeadlessBrowser } from '../../case/verify/browser.mjs';

/**
 * 解析 Node --test 的 TAP 输出，提取精确的用例数、通过数、失败数和每条用例结论。
 */
export function parseTapOutput(tapText) {
  const lines = String(tapText || '').split(/\r?\n/);
  const cases = [];
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const line of lines) {
    const m = line.match(/^\s*(ok|not ok)\s+(\d+)\s*-\s*(.+)$/);
    if (m) {
      const ok = m[1] === 'ok';
      const name = m[3].trim();
      const isSkip = /#\s*(?:SKIP|TODO)/i.test(name);
      cases.push({ index: Number(m[2]), name, ok, skipped: isSkip });
      if (isSkip) skipped += 1;
      else if (ok) passed += 1;
      else failed += 1;
      total += 1;
    }
  }

  // 若未捕获顶级行，回退读取 TAP 汇总注释
  if (total === 0) {
    const passM = tapText.match(/#\s*pass\s+(\d+)/);
    const failM = tapText.match(/#\s*fail\s+(\d+)/);
    const skipM = tapText.match(/#\s*skipped\s+(\d+)/);
    passed = passM ? Number(passM[1]) : 0;
    failed = failM ? Number(failM[1]) : 0;
    skipped = skipM ? Number(skipM[1]) : 0;
    total = passed + failed + skipped;
  }

  return { total, passed, failed, skipped, cases };
}

/**
 * 在隔离工作区真实运行测试脚本（node --test --test-reporter=tap），采集退出码、日志与用例结果。
 * 明确区分 passed / failed / not_executed；无用例或未运行绝不伪造通过。
 */
export async function runNodeTestSuite(executor, testFiles = [], { timeoutMs = 90000, evidenceDir = null, suiteName = 'unit', apis = [] } = {}) {
  const files = testFiles.filter(Boolean);
  if (!files.length) {
    return {
      suiteName,
      status: 'not_executed',
      command: '',
      exitCode: null,
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      cases: [],
      httpCoverage: [],
      stdout: '',
      stderr: '未提供可执行的测试文件',
      durationMs: 0,
      evidencePath: null,
    };
  }

  const args = ['--test', '--test-reporter=tap', '--', ...files.map(f => executor.resolveSafePath(f).rel)];
  const routes = [...new Map(apis.map(({ method, path }) => [method + ' ' + path, { method, path }])).values()];
  const httpCoverage = routes.map(route => ({ ...route, statuses: [] }));
  let run;
  if (routes.length) {
    const dir = await mkdtemp(join(tmpdir(), 'se-http-'));
    const file = join(dir, 'responses.txt');
    try {
      await writeFile(file, '');
      const env = { SE_WORKFLOW_HTTP_OBSERVER: JSON.stringify({ file, routes }) };
      const observer = new URL('./http-observer.mjs', import.meta.url).href;
      args.unshift('--import', observer);
      run = await executor.runCommand(process.execPath, args, { timeoutMs, env });
      run.command = run.command.replace(observer, '<http-observer>');
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        const [index, status] = line.split(' ').map(Number);
        const row = httpCoverage[index];
        if (row && status >= 100 && status <= 599 && !row.statuses.includes(status)) row.statuses.push(status);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } else {
    run = await executor.runCommand(process.execPath, args, { timeoutMs });
  }
  if (run.exitCode === 124) {
    run.stderr = `测试进程未退出（超时 ${timeoutMs}ms）。检查未关闭的 HTTP Server、setInterval 或未 resolve 的 Promise，用 t.after 清理句柄并等待 server.close()。\n${run.stderr || ''}`;
  }
  const parsed = parseTapOutput(run.stdout);
  const status = run.exitCode === 0 && parsed.failed === 0 && parsed.skipped === 0 && parsed.passed > 0 ? 'passed' : 'failed';

  let evidencePath = null;
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
    evidencePath = join(evidenceDir, `${suiteName}-test.tap`);
    await writeFile(
      evidencePath,
      `# command: ${run.command}\n# exitCode: ${run.exitCode}\n# durationMs: ${run.durationMs}\n` +
      httpCoverage.map(r => `# HTTP ${r.method} ${r.path}: ${r.statuses.join(', ') || 'not exercised'}\n`).join('') +
      run.stdout + (run.stderr ? '\n# STDERR:\n' + run.stderr : ''),
      'utf8',
    );
  }

  return {
    suiteName,
    status,
    httpCoverage: httpCoverage.map(r => ({ ...r, successful: r.statuses.some(status => status >= 200 && status < 300) })),
    command: run.command,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    ...parsed,
    stdout: run.stdout,
    stderr: run.stderr,
    durationMs: run.durationMs,
    evidencePath,
  };
}

/**
 * 使用本机真实无头浏览器（Edge/Chrome CDP）对运行中的 Web 应用执行双视口（390px & 1440px）视觉与交互审查。
 * 验证：页面可访问、零未捕获异常、无横向溢出、核心按钮可见且无遮挡（elementFromPoint 命中）、可选交互脚本与截图留证。
 */
export async function runBrowserVisualSuite({
  url,
  evidenceDir,
  viewports = [
    { name: 'mobile-390', width: 390, height: 844 },
    { name: 'desktop-1440', width: 1440, height: 900 },
  ],
  waitForSelector = 'body',
  interactiveCheck = null,
  publicFiles = [],
}) {
  await mkdir(evidenceDir, { recursive: true });
  let executable;
  try {
    executable = findBrowserExecutable().executable;
  } catch (err) {
    return {
      status: 'not_executed',
      reason: err.message,
      viewports: [],
      screenshots: [],
    };
  }

  const profileDir = join(evidenceDir, '.browser-profile');
  let browser;
  const results = [];
  const screenshots = [];

  try {
    browser = await launchHeadlessBrowser({ executable, profileDir });
    for (const vp of viewports) {
      await browser.withPage({ url, width: vp.width, height: vp.height, waitForSelector }, async page => {
        // Startup may disable every control while the first API request is in flight.
        await page.waitFor("Array.from(document.querySelectorAll('button,[role=button],input[type=submit]')).some(b => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !b.closest('[aria-busy=true]') && b.getClientRects().length && getComputedStyle(b).visibility !== 'hidden')");
        await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
        const metrics = await page.evaluate(`(async () => {
          const doc = document.documentElement;
          const overflowX = doc.scrollWidth > doc.clientWidth + 1;
          const buttons = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
            .filter(el => {
              const style = getComputedStyle(el);
              const rect = el.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
            });
          const occluded = [];
          // A button below the fold must be reachable after scrolling. Restore
          // nested scroll positions before the next probe and the screenshot.
          for (const btn of buttons) {
            const restore = [];
            const rect = btn.getBoundingClientRect();
            const center = rect.top + rect.height / 2;
            if (center < 0 || center >= innerHeight) {
              for (let el = btn.parentElement; el; el = el.parentElement) {
                if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
                  restore.push([el, el.scrollLeft, el.scrollTop]);
                }
              }
              btn.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
              await new Promise(resolve => requestAnimationFrame(resolve));
            }
            const r = btn.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!top || !btn.contains(top)) {
              const blockedBy = top ? top.tagName + (top.className ? '.' + top.className : '') : 'outside viewport';
              occluded.push({ text: (btn.textContent || '').trim().slice(0, 40), blockedBy });
            }
            for (const [el, left, top] of restore) el.scrollTo({ left, top, behavior: 'instant' });
          }
          return {
            title: document.title,
            viewportWidth: window.innerWidth,
            scrollWidth: doc.scrollWidth,
            clientWidth: doc.clientWidth,
            overflowX,
            visibleButtonCount: buttons.length,
            occludedButtons: occluded,
            bodyTextSample: (document.body.innerText || '').trim().slice(0, 300),
          };
        })()`);

        let interactiveResult = null;
        if (typeof interactiveCheck === 'function') {
          interactiveResult = await interactiveCheck(page, vp);
        }

        const shotPath = join(evidenceDir, `visual-${vp.name}.png`);
        if (typeof page.captureScreenshot === 'function') {
          await page.captureScreenshot(shotPath);
          screenshots.push(shotPath);
        } else if (typeof page.screenshot === 'function') {
          await page.screenshot(shotPath);
          screenshots.push(shotPath);
        }

        const telemetry = page.getTelemetry();
        const badResources = [];
        const loaded = new Set();
        const origin = new URL(url).origin;
        for (const { url: resourceUrl, pathname, status, mimeType } of telemetry.responses) {
          const css = /\.css$/i.test(pathname);
          const js = /\.m?js$/i.test(pathname);
          if (!css && !js && pathname !== '/') continue;
          if (new URL(resourceUrl, url).origin !== origin) continue;
          const validType = css ? mimeType === 'text/css' : !js || /\/(?:x-)?(?:java|ecma)script$/i.test(mimeType);
          if (status >= 400 || !validType) badResources.push({ pathname, status, mimeType });
          loaded.add(pathname);
        }
        for (const path of ['public/app.js', 'public/styles.css']) {
          const pathname = path.slice('public'.length);
          if (publicFiles.includes(path) && !loaded.has(pathname)) {
            badResources.push({ pathname, reason: '页面没有从静态资源根目录加载该文件' });
          }
        }
        const ok =
          screenshots.includes(shotPath) && metrics.bodyTextSample.length > 0 &&
          metrics.visibleButtonCount > 0 && badResources.length === 0 &&
          metrics.viewportWidth === vp.width && !metrics.overflowX &&
          metrics.occludedButtons.length === 0 &&
          telemetry.pageErrors.length === 0 &&
          (interactiveResult === null || interactiveResult?.ok !== false);

        results.push({
          viewport: vp.name,
          width: vp.width,
          height: vp.height,
          status: ok ? 'passed' : 'failed',
          metrics,
          badResources,
          interactiveResult,
          pageErrors: telemetry.pageErrors,
          consoleErrors: telemetry.consoleErrors,
          screenshotPath: shotPath,
        });
      });
    }

    const allPassed = results.length === viewports.length && results.length > 0 && results.every(r => r.status === 'passed');
    return {
      status: allPassed ? 'passed' : 'failed',
      executable,
      viewports: results,
      screenshots,
    };
  } catch (err) {
    return {
      status: 'failed',
      reason: err.message,
      viewports: results,
      screenshots,
    };
  } finally {
    await browser?.close?.().catch(() => {});
  }
}

/**
 * 将真实测试输出与视觉审查结果绑定到契约的 testMatrix（逐项关联 AC-xx，区分 passed / failed / not_executed）。
 */
export function matchesCriterion(name, id) {
  return new RegExp(`\\b${id}(?![a-z0-9_])`, 'i').test(name);
}

export function bindEvidenceToTestMatrix(testMatrix, suiteResults = [], visualResult = null, requiredSuite = null) {
  return testMatrix.map(row => {
    const matchedCases = [];
    const evidenceRefs = [];

    for (const suite of suiteResults) {
      for (const c of suite.cases ?? []) {
        if (matchesCriterion(c.name, row.acId)) {
          matchedCases.push({ suite: suite.suiteName, name: c.name, ok: c.ok, skipped: c.skipped });
          if (suite.evidencePath) evidenceRefs.push(suite.evidencePath);
        }
      }
    }

    // A broad "AC-01..AC-12" smoke test is useful evidence but cannot
    // substitute for either endpoint's dedicated acceptance test.
    const hasTest = matchedCases.some(c => c.ok && !c.skipped && (!requiredSuite ||
      (c.suite === requiredSuite && !testMatrix.some(other =>
        other.acId !== row.acId && matchesCriterion(c.name, other.acId)))));
    // 视觉类验收项（含 390/1440 或双视口）关联真实浏览器结果
    const needsVisual = row.levels.includes('visual') || /390|1440|滚动|遮挡/.test(row.criterion);
    if (needsVisual && visualResult && visualResult.status !== 'not_executed') {
      for (const vp of visualResult.viewports ?? []) {
        matchedCases.push({
          suite: 'visual',
          name: `${row.acId} 视口 ${vp.viewport}（overflowX=${vp.metrics?.overflowX}, occluded=${vp.metrics?.occludedButtons?.length ?? 0}）`,
          ok: vp.status === 'passed',
          skipped: false,
        });
        if (vp.screenshotPath) evidenceRefs.push(vp.screenshotPath);
      }
    }

    let status = 'not_executed';
    if (matchedCases.length > 0) {
      const hasFail = matchedCases.some(c => !c.ok && !c.skipped);
      const hasPass = matchedCases.some(c => c.ok && !c.skipped);
      status = hasFail ? 'failed' : hasPass && hasTest ? 'passed' : 'not_executed';
    }

    return {
      ...row,
      status,
      matchedCases,
      evidenceRefs: [...new Set(evidenceRefs)],
    };
  });
}
