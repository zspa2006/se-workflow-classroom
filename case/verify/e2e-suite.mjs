import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function closeServerSafe(app) {
  if (!app) return;
  try {
    app.server?.closeAllConnections?.();
  } catch { /* ignore */ }
  await app.close().catch(() => {});
}

async function withFreshServer(createCampusServer, fn) {
  const app = await createCampusServer({ port: 0 });
  try {
    return await fn(app);
  } finally {
    await closeServerSafe(app);
  }
}

async function apiJson(baseUrl, path, { method = 'GET', user, body } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(user ? { 'x-user-id': user.id, 'x-user-role': user.role } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  return { status: response.status, payload };
}

function summarizePageTelemetry(stepName, telemetry) {
  const unexpectedResponses = telemetry.responses.filter(
    r => r.pathname !== '/favicon.ico' && r.status >= 400,
  );
  return {
    stepName,
    pageErrors: telemetry.pageErrors,
    consoleErrors: telemetry.consoleErrors,
    unexpectedResponses,
    requestCount: telemetry.requests.length,
    responseCount: telemetry.responses.length,
    downloads: telemetry.downloads ?? [],
  };
}

function hasUnexpectedBrowserIssues(summary) {
  return (
    summary.pageErrors.length > 0 ||
    summary.consoleErrors.length > 0 ||
    summary.unexpectedResponses.length > 0
  );
}

const VISUAL_CONTROL_PROBE_FN = `(selector) => {
  const el = document.querySelector(selector);
  if (!el) return { found: false, selector };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const fontSizePx = Number(parseFloat(cs.fontSize).toFixed(2));

  const parseColor = str => {
    const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?),\\s*(\\d+(?:\\.\\d+)?)(?:,\\s*([\\d.]+))?\\s*\\)/.exec(str || '');
    if (!m) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
  };
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const toLin = c => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = c => 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
  const ratio = (c1, c2) => {
    const l1 = lum(c1);
    const l2 = lum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  let estimatedContrast = null;
  let contrastReason = '';
  const chain = [];
  let cur = el;
  while (cur) {
    chain.push(cur);
    cur = cur.parentElement;
  }

  // Check if a covering pseudo-element or gradient/image prevents reliable contrast synthesis.
  let blockedReason = null;
  for (const node of chain) {
    const ncs = getComputedStyle(node);
    if (ncs.backgroundImage && ncs.backgroundImage !== 'none') {
      blockedReason = '祖先或元素存在渐变/背景图 (' + ncs.backgroundImage.slice(0, 48) + ')，无法可靠合成纯色背景';
      break;
    }
    if (ncs.backdropFilter && ncs.backdropFilter !== 'none') {
      blockedReason = '存在 backdrop-filter，无法可靠合成背景';
      break;
    }
    if (Number(ncs.opacity) < 1) {
      blockedReason = '存在半透明 opacity=' + ncs.opacity + '，无法可靠合成背景';
      break;
    }
  }

  if (!blockedReason && el.parentElement) {
    const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
    const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit)) {
      const afterStyle = getComputedStyle(hit, '::after');
      const hitTag = hit.className ? '.' + String(hit.className).trim().split(/\\s+/).join('.') : hit.tagName.toLowerCase();
      blockedReason = afterStyle && afterStyle.content !== 'none'
        ? '控件中心被伪元素 ' + hitTag + '::after 覆盖，无法可靠合成视觉背景'
        : '控件中心被 ' + hitTag + ' 覆盖，无法可靠合成视觉背景';
    }
  }

  if (blockedReason) {
    contrastReason = blockedReason;
  } else {
    let effectiveBg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = chain.length - 1; i >= 0; i--) {
      const bg = parseColor(getComputedStyle(chain[i]).backgroundColor);
      if (bg && bg.a > 0) effectiveBg = blend(bg, effectiveBg);
    }
    const fg = parseColor(cs.color);
    if (fg) {
      const effectiveFg = fg.a < 1 ? blend(fg, effectiveBg) : fg;
      estimatedContrast = Number(ratio(effectiveFg, effectiveBg).toFixed(2));
      contrastReason = '基于计算前景色 ' + cs.color + ' 与合成背景色 rgb(' +
        Math.round(effectiveBg.r) + ', ' + Math.round(effectiveBg.g) + ', ' + Math.round(effectiveBg.b) + ') 估算';
    } else {
      contrastReason = '无法解析前景色：' + cs.color;
    }
  }

  return {
    found: true,
    selector,
    fontSizePx,
    estimatedContrast,
    contrastReason,
    rect: {
      x: Number(r.left.toFixed(1)),
      y: Number(r.top.toFixed(1)),
      width: Number(r.width.toFixed(1)),
      height: Number(r.height.toFixed(1)),
    },
  };
}`;

async function collectControlTelemetry(evaluate, {
  selector,
  viewport,
  page,
  state,
  controlName,
  screenshotRef,
  horizontalOverflowPx = 0,
}) {
  const probed = await evaluate(`(${VISUAL_CONTROL_PROBE_FN})(${JSON.stringify(selector)})`);
  return {
    tcId: 'TC-VIEWPORT',
    page,
    state,
    controlName,
    selector,
    viewport,
    fontSizePx: probed?.found ? probed.fontSizePx : null,
    contrastRatio: probed?.found ? probed.estimatedContrast : null,
    estimatedContrast: probed?.found ? probed.estimatedContrast : null,
    contrastReason: probed?.found ? probed.contrastReason : `未找到控件 ${selector}`,
    rect: probed?.found ? probed.rect : null,
    horizontalOverflowPx,
    screenshotRef,
  };
}

const HIT_PROBE_FN = `(selector) => {
  const btn = document.querySelector(selector);
  if (!btn) return { found: false };
  btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = btn.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) {
    return { found: true, visible: false, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
  }
  const clampX = x => Math.min(window.innerWidth - 1, Math.max(1, x));
  const clampY = y => Math.min(window.innerHeight - 1, Math.max(1, y));
  const rawPoints = [
    { name: 'center', x: r.left + r.width / 2, y: r.top + r.height / 2 },
    { name: 'innerLeft', x: r.left + Math.min(14, r.width * 0.2), y: r.top + r.height / 2 },
    { name: 'innerRight', x: r.right - Math.min(14, r.width * 0.2), y: r.top + r.height / 2 },
    { name: 'innerTop', x: r.left + r.width / 2, y: r.top + Math.min(8, r.height * 0.25) },
    { name: 'innerBottom', x: r.left + r.width / 2, y: r.bottom - Math.min(8, r.height * 0.25) },
  ];

  const describeHit = hit => {
    if (!hit) return { hitTag: null, hitId: null, hitClass: null, hitSelector: null, hasAfterOverlay: false };
    const cls = typeof hit.className === 'string' && hit.className.trim()
      ? '.' + hit.className.trim().split(/\\s+/).join('.')
      : '';
    const baseSel = hit.id ? '#' + hit.id : (cls || hit.tagName.toLowerCase());
    const afterStyle = getComputedStyle(hit, '::after');
    const beforeStyle = getComputedStyle(hit, '::before');
    const afterActive = Boolean(afterStyle && afterStyle.content !== 'none' && afterStyle.pointerEvents !== 'none');
    const beforeActive = Boolean(beforeStyle && beforeStyle.content !== 'none' && beforeStyle.pointerEvents !== 'none');
    const hitSelector = afterActive ? baseSel + '::after' : beforeActive ? baseSel + '::before' : baseSel;
    return {
      hitTag: hit.tagName,
      hitId: hit.id || null,
      hitClass: hit.className || null,
      hitSelector,
      hasAfterOverlay: afterActive,
      hasBeforeOverlay: beforeActive,
    };
  };

  const samples = rawPoints.map(pt => {
    const cx = Number(clampX(pt.x).toFixed(1));
    const cy = Number(clampY(pt.y).toFixed(1));
    const hit = document.elementFromPoint(cx, cy);
    // Only button itself or a descendant of button counts as valid hit (never parent container!).
    const valid = Boolean(hit && (hit === btn || btn.contains(hit)));
    return {
      name: pt.name,
      x: cx,
      y: cy,
      valid,
      ...describeHit(hit),
    };
  });

  const center = samples[0];
  return {
    found: true,
    visible: true,
    rect: {
      x: Number(r.left.toFixed(1)),
      y: Number(r.top.toFixed(1)),
      width: Number(r.width.toFixed(1)),
      height: Number(r.height.toFixed(1)),
    },
    center,
    samples,
    allValid: samples.every(s => s.valid),
    centerValid: center.valid,
  };
}`;

async function waitTwoFrames(evaluate) {
  await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
}

async function injectOcclusionHighlight(evaluate, selector, center, hitLabel) {
  await evaluate(`(() => {
    const existing = document.getElementById('verify-occlusion-overlay');
    if (existing) existing.remove();
    const btn = document.querySelector(${JSON.stringify(selector)});
    if (!btn) return;
    const br = btn.getBoundingClientRect();
    const host = document.createElement('div');
    host.id = 'verify-occlusion-overlay';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:99999;';
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:2px solid #d92d20;background:rgba(217,45,32,0.12);box-sizing:border-box;' +
      'left:' + br.left + 'px;top:' + br.top + 'px;width:' + br.width + 'px;height:' + br.height + 'px;';
    const dot = document.createElement('div');
    dot.style.cssText = 'position:fixed;width:10px;height:10px;border-radius:999px;background:#d92d20;border:2px solid #fff;' +
      'left:' + (${center.x} - 5) + 'px;top:' + (${center.y} - 5) + 'px;';
    const tag = document.createElement('div');
    tag.textContent = ${JSON.stringify(`BLOCKED (${center.x}, ${center.y}) -> ${hitLabel}`)};
    tag.style.cssText = 'position:fixed;left:' + Math.max(8, br.left) + 'px;top:' + Math.max(8, br.bottom + 6) +
      'px;padding:3px 8px;border-radius:6px;background:#b42318;color:#fff;font:600 11px/1.3 sans-serif;box-shadow:0 2px 8px rgba(0,0,0,0.2);';
    host.append(box, dot, tag);
    document.body.append(host);
  })()`);
}

async function removeOcclusionHighlight(evaluate) {
  await evaluate("document.getElementById('verify-occlusion-overlay')?.remove()");
}

async function runDisplayE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots }) {
  return withFreshServer(createCampusServer, async app => {
    const apiDetail = await apiJson(app.url, '/api/activities/ACT-1001');
    const apiActivity = apiDetail.payload;
    const shotName = 'tc-display-1440x1000.png';
    const shotRel = `${modeRelDir}/screenshots/${shotName}`;
    const shotPath = join(modeDir, 'screenshots', shotName);

    return browser.withPage({
      url: `${app.url}/?role=student&id=2026001&activity=ACT-1001`,
      width: 1440,
      height: 1000,
      waitForSelector: '.detail-card h2',
    }, async ({ evaluate, waitForSelector, captureScreenshot, getTelemetry }) => {
      await waitForSelector('.activity-card.is-active');
      await waitTwoFrames(evaluate);
      await captureScreenshot(shotPath);
      screenshots.push(shotRel);

      const dom = await evaluate(`(() => {
        const h2 = document.querySelector('.detail-card h2')?.textContent?.trim() ?? '';
        const pill = document.querySelector('.detail-card .quota-pill')?.textContent?.trim() ?? '';
        const dds = Array.from(document.querySelectorAll('.detail-card .facts dd')).map(n => n.textContent.trim());
        const card = document.querySelector('.activity-card.is-active');
        const expectedTime = window.CampusApp.formatTime(${JSON.stringify(apiActivity.startAt)});
        return {
          title: h2,
          pill,
          startTimeText: dds[0] ?? '',
          capacityText: dds[1] ?? '',
          organizerText: dds[2] ?? '',
          remainingText: dds[3] ?? '',
          expectedTime,
          cardTitle: card?.querySelector('.activity-title')?.textContent?.trim() ?? '',
          cardTime: card?.querySelector('.activity-meta')?.textContent?.trim() ?? '',
          cardQuota: card?.querySelector('.quota-badge')?.textContent?.trim() ?? '',
        };
      })()`);

      const telemetry = getTelemetry();
      const telSummary = summarizePageTelemetry('TC-DISPLAY (1440x1000)', telemetry);
      browserLogs.push(telSummary);

      const expectedQuotaText = `剩余 ${apiActivity.quota.remaining} / ${apiActivity.capacity}`;
      const passed = Boolean(
        !hasUnexpectedBrowserIssues(telSummary) &&
        apiDetail.status === 200 &&
        dom.title === apiActivity.title &&
        dom.cardTitle === apiActivity.title &&
        dom.startTimeText === dom.expectedTime &&
        dom.cardTime === dom.expectedTime &&
        dom.pill === expectedQuotaText &&
        dom.cardQuota === expectedQuotaText &&
        dom.capacityText === `${apiActivity.capacity} 人` &&
        dom.remainingText === `${apiActivity.quota.remaining} 人`,
      );

      return {
        passed,
        operation: '浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致',
        expected: `PG-1 显示 ${apiActivity.title}、${dom.expectedTime}、${expectedQuotaText}`,
        actual: `PG-1 显示 ${dom.title}、${dom.startTimeText}、${dom.pill}（截图 ${shotRel}）`,
        symptom: passed ? null : 'PG-1 展示字段与 API 不一致或存在控制台/网络错误',
        fault: passed ? null : { task: 'D1-T3', file: 'public/app.js', symbol: 'renderDetail()' },
        rootCause: passed ? null : '页面展示与活动详情接口字段不匹配',
        evidencePaths: [shotRel],
        details: { dom, telemetry: telSummary },
      };
    });
  });
}

async function runDuplicateE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots }) {
  return withFreshServer(createCampusServer, async app => {
    const created = await apiJson(app.url, '/api/activities', {
      method: 'POST',
      user: { id: 'T1001', role: 'organizer' },
      body: { title: '桌面重复报名 E2E 活动', startAt: '2027-03-03T15:00:00+08:00', capacity: 3 },
    });
    const activityId = created.payload?.id;
    const studentId = '2026821';
    const shotName = 'tc-duplicate-1440x1000.png';
    const shotRel = `${modeRelDir}/screenshots/${shotName}`;
    const shotPath = join(modeDir, 'screenshots', shotName);

    return browser.withPage({
      url: `${app.url}/?role=student&id=${studentId}&activity=${encodeURIComponent(activityId)}`,
      width: 1440,
      height: 1000,
      waitForSelector: '#registration-slot .btn-solid:not([disabled])',
    }, async ({ evaluate, waitFor, waitForSelector, pointerClick, captureScreenshot, getTelemetry }) => {
      await waitTwoFrames(evaluate);
      const hit1 = await evaluate(`(${HIT_PROBE_FN})('#registration-slot .btn-solid')`);
      if (!hit1.centerValid) {
        throw new Error(`TC-DUPLICATE 首次点击坐标未命中报名按钮：${JSON.stringify(hit1.center)}`);
      }
      await pointerClick(hit1.center.x, hit1.center.y);
      await waitFor("document.querySelector('#registration-slot .inline-message.is-ok') && document.querySelector('#registration-slot .btn-solid:not([disabled])')");
      await waitTwoFrames(evaluate);

      const hit2 = await evaluate(`(${HIT_PROBE_FN})('#registration-slot .btn-solid')`);
      if (!hit2.centerValid) {
        throw new Error(`TC-DUPLICATE 第二次点击坐标未命中报名按钮：${JSON.stringify(hit2.center)}`);
      }
      await pointerClick(hit2.center.x, hit2.center.y);
      await waitFor("document.querySelector('#registration-slot .inline-message.is-warn') && !document.querySelector('#toast')?.hidden");
      await waitTwoFrames(evaluate);

      await captureScreenshot(shotPath);
      screenshots.push(shotRel);

      const dom = await evaluate(`(() => ({
        inlineText: document.querySelector('#registration-slot .inline-message')?.textContent?.trim() ?? '',
        inlineClass: document.querySelector('#registration-slot .inline-message')?.className ?? '',
        toastText: document.querySelector('#toast')?.textContent?.trim() ?? '',
        pillText: document.querySelector('.detail-card .quota-pill')?.textContent?.trim() ?? '',
      }))()`);

      const afterRoster = await apiJson(app.url, `/api/activities/${activityId}/registrations`, {
        user: { id: 'T1001', role: 'organizer' },
      });
      const telemetry = getTelemetry();
      const postRequests = telemetry.requests.filter(
        r => r.method === 'POST' && r.pathname === `/api/activities/${activityId}/registrations`,
      );
      const telSummary = summarizePageTelemetry('TC-DUPLICATE (1440x1000)', telemetry);
      browserLogs.push(telSummary);

      const passed = Boolean(
        !hasUnexpectedBrowserIssues(telSummary) &&
        postRequests.length === 2 &&
        dom.inlineClass.includes('is-warn') &&
        dom.inlineText.includes('已报过该活动') &&
        dom.pillText === '剩余 2 / 3' &&
        afterRoster.payload?.count === 1,
      );

      return {
        passed,
        operation: `桌面端学生 ${studentId} 在新活动 ${activityId}(容量 3) 真实指针连点两次「提交报名」`,
        expected: '第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条',
        actual: `两次真实点击触发 ${postRequests.length} 次 POST，页面提示「${dom.inlineText}」，余量「${dom.pillText}」，名单 ${afterRoster.payload?.count} 条`,
        symptom: passed ? null : '桌面端重复点击未能正确提示重复报名或名额/名单有误',
        fault: passed ? null : { task: 'D2-T3', file: 'public/registration.js', symbol: 'renderStudent()' },
        rootCause: passed ? null : '重复点击报名后的前端提示或状态刷新异常',
        evidencePaths: [shotRel],
        details: { dom, postCount: postRequests.length, afterRoster: afterRoster.payload, telemetry: telSummary },
      };
    });
  });
}

async function runFullE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots }) {
  return withFreshServer(createCampusServer, async app => {
    const shotName = 'tc-full-1440x1000.png';
    const shotRel = `${modeRelDir}/screenshots/${shotName}`;
    const shotPath = join(modeDir, 'screenshots', shotName);

    return browser.withPage({
      url: `${app.url}/?role=student&id=2026822&activity=ACT-1002`,
      width: 1440,
      height: 1000,
      waitForSelector: '#registration-slot .btn-solid',
    }, async ({ evaluate, captureScreenshot, getTelemetry }) => {
      await waitTwoFrames(evaluate);
      await captureScreenshot(shotPath);
      screenshots.push(shotRel);

      const dom = await evaluate(`(() => {
        const btn = document.querySelector('#registration-slot .btn-solid');
        const pill = document.querySelector('.detail-card .quota-pill');
        return {
          title: document.querySelector('.detail-card h2')?.textContent?.trim() ?? '',
          buttonDisabled: Boolean(btn?.disabled),
          buttonText: btn?.textContent?.trim() ?? '',
          pillText: pill?.textContent?.trim() ?? '',
          pillIsFull: Boolean(pill?.classList.contains('is-full')),
        };
      })()`);

      const telemetry = getTelemetry();
      const telSummary = summarizePageTelemetry('TC-FULL (1440x1000)', telemetry);
      browserLogs.push(telSummary);

      const passed = Boolean(
        !hasUnexpectedBrowserIssues(telSummary) &&
        dom.title === '开源软件工作坊' &&
        dom.buttonDisabled === true &&
        dom.buttonText === '名额已满' &&
        dom.pillIsFull === true &&
        dom.pillText === '剩余 0 / 2',
      );

      return {
        passed,
        operation: '浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案',
        expected: '按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」',
        actual: `按钮 disabled=${dom.buttonDisabled} 文案「${dom.buttonText}」，余量「${dom.pillText}」`,
        symptom: passed ? null : '满员活动未禁用报名按钮或文案异常',
        fault: passed ? null : { task: 'D2-T3', file: 'public/registration.js', symbol: 'renderStudent()' },
        rootCause: passed ? null : '满员状态下按钮禁用或文案未按 quota.remaining === 0 渲染',
        evidencePaths: [shotRel],
        details: { dom, telemetry: telSummary },
      };
    });
  });
}

async function runExportE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots, downloads }) {
  return withFreshServer(createCampusServer, async app => {
    const rosterRes = await apiJson(app.url, '/api/activities/ACT-1001/registrations', {
      user: { id: 'T1001', role: 'organizer' },
    });
    const expectedRoster = rosterRes.payload?.rows ?? [];

    const tempDlDir = await mkdtemp(join(tmpdir(), 'campus-verify-dl-'));
    const shotName = 'tc-export-1440x1000.png';
    const shotRel = `${modeRelDir}/screenshots/${shotName}`;
    const shotPath = join(modeDir, 'screenshots', shotName);
    const csvFilename = 'ACT-1001-registrations.csv';
    const archivedCsvRel = `${modeRelDir}/downloads/${csvFilename}`;
    const archivedCsvPath = join(modeDir, 'downloads', csvFilename);

    try {
      const filesBefore = await readdir(tempDlDir);
      if (filesBefore.length !== 0) {
        throw new Error(`临时下载目录非空：${tempDlDir}`);
      }

      return await browser.withPage({
        url: `${app.url}/?role=organizer&id=T1001&activity=ACT-1001`,
        width: 1440,
        height: 1000,
        downloadPath: tempDlDir,
        waitForSelector: '[data-export]',
      }, async ({ evaluate, waitFor, waitForSelector, waitForDownload, pointerClick, captureScreenshot, getTelemetry }) => {
        await waitForSelector('.roster tbody tr');
        await waitTwoFrames(evaluate);

        const hit = await evaluate(`(${HIT_PROBE_FN})('[data-export]')`);
        if (!hit.centerValid) {
          throw new Error(`导出按钮坐标命中失败：${JSON.stringify(hit.center)}`);
        }

        await pointerClick(hit.center.x, hit.center.y);
        await waitFor("Boolean(document.querySelector('#toast:not([hidden])'))");
        const downloadInfo = await waitForDownload({ filename: csvFilename, timeoutMs: 10000 });
        await waitTwoFrames(evaluate);
        await captureScreenshot(shotPath);
        screenshots.push(shotRel);

        const toastText = await evaluate("document.querySelector('#toast')?.textContent?.trim() ?? ''");
        const rawBuf = await readFile(downloadInfo.filePath);
        const bomOk = rawBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
        const utf8Body = bomOk ? rawBuf.subarray(3).toString('utf8') : rawBuf.toString('utf8');
        const lines = utf8Body.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
        const parsedRows = lines.map(l => l.split(','));
        const headerOk = parsedRows[0]?.[0] === '学号' && parsedRows[0]?.[1] === '报名时间';
        const dataRows = parsedRows.slice(1);
        const rowsMatch =
          dataRows.length === expectedRoster.length &&
          expectedRoster.every((exp, idx) => dataRows[idx]?.[0] === exp.studentId && dataRows[idx]?.[1] === exp.registeredAt);

        await mkdir(join(modeDir, 'downloads'), { recursive: true });
        await copyFile(downloadInfo.filePath, archivedCsvPath);
        downloads.push(archivedCsvRel);

        const telemetry = getTelemetry();
        const csvRequests = telemetry.responses.filter(
          r => r.pathname === '/api/activities/ACT-1001/registrations.csv',
        );
        const telSummary = summarizePageTelemetry('TC-EXPORT (1440x1000)', telemetry);
        browserLogs.push(telSummary);

        const expectedToast = `已导出 ${expectedRoster.length} 条报名记录。`;
        const passed = Boolean(
          !hasUnexpectedBrowserIssues(telSummary) &&
          toastText === expectedToast &&
          downloadInfo.state === 'completed' &&
          csvRequests.some(r => r.status === 200) &&
          bomOk &&
          headerOk &&
          rowsMatch &&
          existsSync(archivedCsvPath),
        );

        return {
          passed,
          operation: 'T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV',
          expected: `Toast 为「${expectedToast}」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、${expectedRoster.length} 行数据与 API 一致`,
          actual: `Toast「${toastText}」，下载 state=${downloadInfo.state} (${rawBuf.length}B, BOM=${bomOk})，表头=${parsedRows[0]?.join(',')}，数据行=${dataRows.length}/${expectedRoster.length}（已归档 ${archivedCsvRel}）`,
          symptom: passed ? null : 'CSV 真实导出下载或文件内容校验失败',
          fault: passed ? null : { task: 'D2-T2', file: 'modules/registration/roster.mjs', symbol: 'csv()' },
          rootCause: passed ? null : 'CSV 导出请求、编码 BOM 或记录内容不符',
          evidencePaths: [shotRel, archivedCsvRel],
          details: {
            toastText,
            bomHex: rawBuf.subarray(0, 3).toString('hex'),
            header: parsedRows[0] ?? null,
            dataRows,
            csvRequestStatuses: csvRequests.map(r => r.status),
            downloadState: downloadInfo.state,
            telemetry: telSummary,
          },
        };
      });
    } finally {
      await rm(tempDlDir, { recursive: true, force: true }).catch(() => {});
      const tempDownloadsRemoved = !existsSync(tempDlDir);
      if (!tempDownloadsRemoved) {
        throw new Error(`临时下载目录清理失败：${tempDlDir}`);
      }
    }
  });
}

async function probeStudentViewport({
  createCampusServer,
  browser,
  viewport,
  modeDir,
  modeRelDir,
  browserLogs,
  screenshots,
  visualTelemetry,
}) {
  const vpLabel = `${viewport.width}x${viewport.height}`;
  const rawShotName = `tc-viewport-student-${vpLabel}.png`;
  const rawShotRel = `${modeRelDir}/screenshots/${rawShotName}`;
  const rawShotPath = join(modeDir, 'screenshots', rawShotName);
  const resultShotName = `tc-viewport-result-${vpLabel}.png`;
  const resultShotRel = `${modeRelDir}/screenshots/${resultShotName}`;
  const resultShotPath = join(modeDir, 'screenshots', resultShotName);

  const studentResult = await withFreshServer(createCampusServer, async app => {
    const studentId = viewport.width <= 520 ? '2026902' : '2026901';
    return browser.withPage({
      url: `${app.url}/?role=student&id=${studentId}&activity=ACT-1003`,
      width: viewport.width,
      height: viewport.height,
      waitForSelector: '#registration-slot .btn-solid:not([disabled])',
    }, async ({ evaluate, waitFor, pointerClick, captureScreenshot, sleep, getTelemetry }) => {
      await waitTwoFrames(evaluate);
      // 1. Capture raw screenshot before scroll or DOM changes.
      await captureScreenshot(rawShotPath);
      screenshots.push(rawShotRel);

      // 2. Check horizontal overflow.
      const overflow = await evaluate('({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) })');

      // 3. Collect visualTelemetry for student submit button against raw screenshot state.
      visualTelemetry.push(await collectControlTelemetry(evaluate, {
        selector: '#registration-slot .btn-solid',
        viewport: vpLabel,
        page: 'PG-1',
        state: 'available',
        controlName: '学生报名按钮',
        screenshotRef: rawShotRel,
        horizontalOverflowPx: overflow.overflowPx,
      }));

      // 4. Scroll target button into view, re-measure rect, sample center + inner points.
      await evaluate("document.querySelector('#registration-slot .btn-solid')?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })");
      await waitTwoFrames(evaluate);
      const hitProbe = await evaluate(`(${HIT_PROBE_FN})('#registration-slot .btn-solid')`);
      if (!hitProbe.found || !hitProbe.visible) {
        throw new Error(`${vpLabel} 学生报名按钮不可见`);
      }

      // 5. Real CDP pointer click at probed center coordinate.
      const beforePosts = getTelemetry().requests.filter(
        r => r.method === 'POST' && r.pathname === '/api/activities/ACT-1003/registrations',
      ).length;
      await pointerClick(hitProbe.center.x, hitProbe.center.y);

      const deadline = Date.now() + (hitProbe.centerValid ? 3500 : 800);
      while (Date.now() < deadline) {
        const done = await evaluate("Boolean(document.querySelector('#registration-slot .inline-message.is-ok'))");
        if (done) break;
        await sleep(80);
      }

      const afterPosts = getTelemetry().requests.filter(
        r => r.method === 'POST' && r.pathname === '/api/activities/ACT-1003/registrations',
      ).length;
      const postRequestCount = afterPosts - beforePosts;
      const uiFeedback = await evaluate(`(() => {
        const msg = document.querySelector('#registration-slot .inline-message');
        const toast = document.querySelector('#toast');
        return {
          inlineText: msg?.textContent?.trim() ?? '',
          inlineClass: msg?.className ?? '',
          hasSuccess: Boolean(msg?.classList.contains('is-ok')),
          toastHidden: Boolean(toast?.hidden ?? true),
          toastText: toast?.textContent?.trim() ?? '',
        };
      })()`);

      let annotatedShotRel = null;
      const occluded = !hitProbe.centerValid;
      if (occluded) {
        const annotName = `tc-viewport-student-${vpLabel}-annotated.png`;
        annotatedShotRel = `${modeRelDir}/screenshots/${annotName}`;
        await injectOcclusionHighlight(evaluate, '#registration-slot .btn-solid', hitProbe.center, hitProbe.center.hitSelector);
        await waitTwoFrames(evaluate);
        await captureScreenshot(join(modeDir, 'screenshots', annotName));
        screenshots.push(annotatedShotRel);
        await removeOcclusionHighlight(evaluate);
      }

      let resultPreseeded = false;
      if (uiFeedback.hasSuccess) {
        await waitTwoFrames(evaluate);
        await captureScreenshot(resultShotPath);
        screenshots.push(resultShotRel);
        const resultOverflow = await evaluate('Math.max(0, document.documentElement.scrollWidth - window.innerWidth)');
        visualTelemetry.push(await collectControlTelemetry(evaluate, {
          selector: '#registration-slot .inline-message.is-ok',
          viewport: vpLabel,
          page: 'PG-1',
          state: 'result',
          controlName: '报名结果提示',
          screenshotRef: resultShotRel,
          horizontalOverflowPx: resultOverflow,
        }));
      }

      const telemetry = getTelemetry();
      const telSummary = summarizePageTelemetry(`TC-VIEWPORT student ${vpLabel}`, telemetry);
      browserLogs.push(telSummary);

      return {
        viewport: vpLabel,
        overflowPx: overflow.overflowPx,
        hitProbe,
        postRequestCount,
        uiFeedback,
        occluded,
        rawShotRel,
        annotatedShotRel,
        resultCaptured: uiFeedback.hasSuccess,
        resultPreseeded,
        resultShotRel: uiFeedback.hasSuccess ? resultShotRel : null,
        telemetry: telSummary,
      };
    });
  });

  // If occluded (e.g. narrow 390x844 blocked click), independently inspect the result state at this viewport
  // by submitting cleanly in desktop width first and switching metrics to the target viewport.
  let resultInfo = {
    captured: studentResult.resultCaptured,
    preseeded: false,
    shotRel: studentResult.resultShotRel,
    overflowPx: 0,
  };
  if (!studentResult.resultCaptured) {
    resultInfo = await withFreshServer(createCampusServer, async app => {
      return browser.withPage({
        url: `${app.url}/?role=student&id=2026903&activity=ACT-1003`,
        width: 1440,
        height: 1000,
        waitForSelector: '#registration-slot .btn-solid:not([disabled])',
      }, async ({ browserConn, sessionId, evaluate, waitFor, pointerClick, captureScreenshot, getTelemetry }) => {
        const hit = await evaluate(`(${HIT_PROBE_FN})('#registration-slot .btn-solid')`);
        await pointerClick(hit.center.x, hit.center.y);
        await waitFor("Boolean(document.querySelector('#registration-slot .inline-message.is-ok'))");
        await browserConn.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: 1,
          mobile: viewport.width <= 520,
        }, sessionId);
        await waitTwoFrames(evaluate);
        const resultOverflow = await evaluate('Math.max(0, document.documentElement.scrollWidth - window.innerWidth)');
        await captureScreenshot(resultShotPath);
        screenshots.push(resultShotRel);
        visualTelemetry.push(await collectControlTelemetry(evaluate, {
          selector: '#registration-slot .inline-message.is-ok',
          viewport: vpLabel,
          page: 'PG-1',
          state: 'result-preseeded',
          controlName: '报名结果提示',
          screenshotRef: resultShotRel,
          horizontalOverflowPx: resultOverflow,
        }));
        const telSummary = summarizePageTelemetry(`TC-VIEWPORT result-preseeded ${vpLabel}`, getTelemetry());
        browserLogs.push(telSummary);
        return {
          captured: !hasUnexpectedBrowserIssues(telSummary),
          preseeded: true,
          shotRel: resultShotRel,
          overflowPx: resultOverflow,
        };
      });
    });
  }

  // Organizer PG-2 check at this viewport.
  const orgShotName = `tc-viewport-organizer-${vpLabel}.png`;
  const orgShotRel = `${modeRelDir}/screenshots/${orgShotName}`;
  const orgShotPath = join(modeDir, 'screenshots', orgShotName);
  const organizerResult = await withFreshServer(createCampusServer, async app => {
    return browser.withPage({
      url: `${app.url}/?role=organizer&id=T1001&activity=ACT-1001`,
      width: viewport.width,
      height: viewport.height,
      waitForSelector: '.roster tbody tr',
    }, async ({ evaluate, captureScreenshot, getTelemetry }) => {
      await waitTwoFrames(evaluate);
      const overflowPx = await evaluate('Math.max(0, document.documentElement.scrollWidth - window.innerWidth)');
      await captureScreenshot(orgShotPath);
      screenshots.push(orgShotRel);
      const exportHit = await evaluate(`(${HIT_PROBE_FN})('[data-export]')`);
      visualTelemetry.push(await collectControlTelemetry(evaluate, {
        selector: '.roster th',
        viewport: vpLabel,
        page: 'PG-2',
        state: 'organizer-roster',
        controlName: '组织者名单表头',
        screenshotRef: orgShotRel,
        horizontalOverflowPx: overflowPx,
      }));
      visualTelemetry.push(await collectControlTelemetry(evaluate, {
        selector: '[data-export]',
        viewport: vpLabel,
        page: 'PG-2',
        state: 'organizer-roster',
        controlName: '导出 CSV 按钮',
        screenshotRef: orgShotRel,
        horizontalOverflowPx: overflowPx,
      }));
      const telSummary = summarizePageTelemetry(`TC-VIEWPORT organizer ${vpLabel}`, getTelemetry());
      browserLogs.push(telSummary);
      return {
        overflowPx,
        exportHitValid: Boolean(exportHit.centerValid),
        shotRel: orgShotRel,
        telemetry: telSummary,
      };
    });
  });

  const stepPassed = Boolean(
    !hasUnexpectedBrowserIssues(studentResult.telemetry) &&
    !hasUnexpectedBrowserIssues(organizerResult.telemetry) &&
    studentResult.overflowPx === 0 &&
    resultInfo.overflowPx === 0 &&
    organizerResult.overflowPx === 0 &&
    studentResult.hitProbe.centerValid &&
    studentResult.postRequestCount === 1 &&
    studentResult.uiFeedback.hasSuccess &&
    resultInfo.captured &&
    organizerResult.exportHitValid,
  );

  return {
    viewport: vpLabel,
    passed: stepPassed,
    student: studentResult,
    result: resultInfo,
    organizer: organizerResult,
  };
}

async function runViewportE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots, visualTelemetry }) {
  const desktop = await probeStudentViewport({
    createCampusServer,
    browser,
    viewport: { width: 1440, height: 1000 },
    modeDir,
    modeRelDir,
    browserLogs,
    screenshots,
    visualTelemetry,
  });
  const narrow = await probeStudentViewport({
    createCampusServer,
    browser,
    viewport: { width: 390, height: 844 },
    modeDir,
    modeRelDir,
    browserLogs,
    screenshots,
    visualTelemetry,
  });

  const evidencePaths = [
    desktop.student.rawShotRel,
    desktop.result.shotRel,
    desktop.organizer.shotRel,
    narrow.student.rawShotRel,
    ...(narrow.student.annotatedShotRel ? [narrow.student.annotatedShotRel] : []),
    ...(narrow.result.shotRel ? [narrow.result.shotRel] : []),
    narrow.organizer.shotRel,
  ].filter(Boolean);

  const passed = desktop.passed && narrow.passed;
  const narrowOccluded = narrow.student.occluded;
  const narrowHitSelector = narrow.student.hitProbe?.center?.hitSelector ?? null;

  const signature = {
    desktopPassed: desktop.passed,
    narrowPassed: narrow.passed,
    narrowOccluded,
    narrowRequestCount: narrow.student.postRequestCount,
    hitSelector: narrowHitSelector,
    hitTag: narrow.student.hitProbe?.center?.hitTag ?? null,
    desktopOverflowPx: Math.max(desktop.student.overflowPx, desktop.result.overflowPx, desktop.organizer.overflowPx),
    narrowOverflowPx: Math.max(narrow.student.overflowPx, narrow.result.overflowPx, narrow.organizer.overflowPx),
  };

  let fault = null;
  let symptom = null;
  let rootCause = null;
  if (!passed) {
    if (narrowOccluded && narrow.student.postRequestCount === 0) {
      symptom = `390×844 窄屏下学生报名按钮中心 (${narrow.student.hitProbe.center.x}, ${narrow.student.hitProbe.center.y}) 被 ${narrowHitSelector} 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）`;
      fault = {
        task: 'D2-T3',
        file: 'public/registration.css',
        selector: narrowHitSelector || '.registration-actions::after',
      };
      rootCause = `窄屏样式 (@media max-width: 520px) 中 ${fault.selector} 拦截了学生报名按钮中心坐标的指针事件`;
    } else {
      symptom = `视口或交互检查失败（桌面 passed=${desktop.passed}，窄屏 passed=${narrow.passed}，overflow=[${signature.desktopOverflowPx}, ${signature.narrowOverflowPx}]）`;
      fault = {
        task: 'D2-T3',
        file: 'public/registration.css',
        selector: narrowHitSelector || '#registration-slot .btn-solid',
      };
      rootCause = '双视口布局溢出或按钮交互/页面反馈未达标';
    }
  }

  return {
    passed,
    operation: '在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查',
    expected: '双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出',
    actual: `桌面 1440×1000: passed=${desktop.passed}(POST=${desktop.student.postRequestCount}, overflow=${signature.desktopOverflowPx}px)；窄屏 390×844: passed=${narrow.passed}(occluded=${narrowOccluded}, hit=${narrowHitSelector}, POST=${narrow.student.postRequestCount}, overflow=${signature.narrowOverflowPx}px)`,
    symptom,
    fault,
    rootCause,
    signature,
    evidencePaths,
    details: { desktop, narrow },
  };
}

export async function runE2eSuite({ createCampusServer, browser, modeDir, modeRelDir } = {}) {
  const browserLogs = [];
  const screenshots = [];
  const downloads = [];
  const visualTelemetry = [];

  await mkdir(join(modeDir, 'screenshots'), { recursive: true });
  await mkdir(join(modeDir, 'downloads'), { recursive: true });

  const tcDisplay = await runDisplayE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots });
  const tcDuplicate = await runDuplicateE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots });
  const tcFull = await runFullE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots });
  const tcExport = await runExportE2e({ createCampusServer, browser, modeDir, modeRelDir, browserLogs, screenshots, downloads });
  const tcViewport = await runViewportE2e({
    createCampusServer,
    browser,
    modeDir,
    modeRelDir,
    browserLogs,
    screenshots,
    visualTelemetry,
  });

  const browserLogRel = modeRelDir ? `${modeRelDir}/browser-log.json` : 'browser-log.json';
  await writeFile(join(modeDir, 'browser-log.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    steps: browserLogs,
    screenshots,
    downloads,
  }, null, 2), 'utf8');

  const missingScreenshots = screenshots.filter(rel => {
    const fileName = rel.split('/').pop();
    return !existsSync(join(modeDir, 'screenshots', fileName));
  });

  return {
    browserLogRel,
    screenshots,
    downloads,
    visualTelemetry,
    missingScreenshots,
    tempDownloadsRemoved: true,
    resultsByTcId: {
      'TC-DISPLAY': tcDisplay,
      'TC-DUPLICATE': tcDuplicate,
      'TC-FULL': tcFull,
      'TC-EXPORT': tcExport,
      'TC-VIEWPORT': tcViewport,
    },
  };
}
