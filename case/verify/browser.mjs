import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function browserProbeCandidates(explicitPath) {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const candidates = [];
  const add = (label, filePath) => {
    if (typeof filePath === 'string' && filePath.trim() && !candidates.some(c => c.path === filePath.trim())) {
      candidates.push({ label, path: filePath.trim() });
    }
  };
  add('CLI/参数指定', explicitPath);
  add('环境变量 VERIFY_BROWSER_PATH', process.env.VERIFY_BROWSER_PATH);
  add('环境变量 CHROME_PATH', process.env.CHROME_PATH);
  add('环境变量 CHROME_BIN', process.env.CHROME_BIN);
  add('Microsoft Edge (x86)', join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  add('Microsoft Edge (x64)', join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  add('Microsoft Edge (LocalAppData)', localAppData ? join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '');
  add('Google Chrome (x64)', join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  add('Google Chrome (x86)', join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  add('Google Chrome (LocalAppData)', localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '');
  return candidates;
}

export function findBrowserExecutable({ explicitPath, simulateMissing = false } = {}) {
  const probed = [];
  if (simulateMissing || process.env.VERIFY_SIMULATE_MISSING_BROWSER === '1') {
    const hasExplicit = typeof explicitPath === 'string' && explicitPath.trim().length > 0;
  if (hasExplicit && !existsSync(explicitPath.trim())) {
    for (const item of browserProbeCandidates(explicitPath)) {
      probed.push({ ...item, exists: existsSync(item.path) });
    }
    const err = new Error(
      `指定的浏览器路径不存在：${explicitPath.trim()}。已探测路径：\n` +
      probed.map(p => `  - ${p.label}: ${p.path} (${p.exists ? '存在' : '不存在'})`).join('\n') +
      '\n修复办法：传入有效的 --browser-path，或移除该参数以自动探测本机 Microsoft Edge / Google Chrome。'
    );
    err.code = 'E_BROWSER_NOT_FOUND';
    err.probed = probed;
    throw err;
  }
  for (const item of browserProbeCandidates(explicitPath)) {
      probed.push({ ...item, exists: false });
    }
    const err = new Error(
      '未检测到可用的无头浏览器（已模拟浏览器不可用）。已探测路径：\n' +
      probed.map(p => `  - ${p.label}: ${p.path}`).join('\n') +
      '\n修复办法：安装 Microsoft Edge 或 Google Chrome，或通过 --browser-path / VERIFY_BROWSER_PATH 指定可执行文件。'
    );
    err.code = 'E_BROWSER_NOT_FOUND';
    err.probed = probed;
    throw err;
  }
  const hasExplicit = typeof explicitPath === 'string' && explicitPath.trim().length > 0;
  if (hasExplicit && !existsSync(explicitPath.trim())) {
    for (const item of browserProbeCandidates(explicitPath)) {
      probed.push({ ...item, exists: existsSync(item.path) });
    }
    const err = new Error(
      `指定的浏览器路径不存在：${explicitPath.trim()}。已探测路径：\n` +
      probed.map(p => `  - ${p.label}: ${p.path} (${p.exists ? '存在' : '不存在'})`).join('\n') +
      '\n修复办法：传入有效的 --browser-path，或移除该参数以自动探测本机 Microsoft Edge / Google Chrome。'
    );
    err.code = 'E_BROWSER_NOT_FOUND';
    err.probed = probed;
    throw err;
  }
  for (const item of browserProbeCandidates(explicitPath)) {
    const ok = existsSync(item.path);
    probed.push({ ...item, exists: ok });
    if (ok) return { executable: item.path, label: item.label, probed };
  }
  const err = new Error(
    '未检测到可用的 Microsoft Edge 或 Google Chrome 可执行文件。已探测路径：\n' +
    probed.map(p => `  - ${p.label}: ${p.path}`).join('\n') +
    '\n修复办法：安装 Microsoft Edge 或 Google Chrome，或设置环境变量 VERIFY_BROWSER_PATH=<浏览器绝对路径>。'
  );
  err.code = 'E_BROWSER_NOT_FOUND';
  err.probed = probed;
  throw err;
}

async function waitForDevtools(profileDir, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const [port, endpoint] = (await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
      if (/^\d+$/.test(port) && /^\/devtools\/browser\/[\w-]+$/.test(endpoint)) {
        return `ws://127.0.0.1:${port}${endpoint}`;
      }
    } catch {
      // DevTools port still starting.
    }
    await sleep(100);
  }
  throw new Error('等待浏览器写入 DevToolsActivePort 超时');
}

function connectSocket(webSocketUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const pending = new Map();
    const listeners = new Map();
    let seq = 0;

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}, sessionId, timeoutMs = 15000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`CDP ${method} 超时（>${timeoutMs}ms）`));
              }
            }, timeoutMs);
            pending.set(id, {
              resolve: val => { clearTimeout(timer); res(val); },
              reject: err => { clearTimeout(timer); rej(err); },
              method,
            });
            socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          });
        },
        on(method, fn) {
          if (!listeners.has(method)) listeners.set(method, []);
          listeners.get(method).push(fn);
        },
        off(method, fn) {
          const list = listeners.get(method);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        },
        close() {
          for (const [, task] of pending) task.reject(new Error('CDP socket closed'));
          pending.clear();
          socket.close();
        },
      });
    });
    socket.addEventListener('error', () => reject(new Error('浏览器 DevTools WebSocket 连接失败')));
    socket.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const task = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) task.reject(new Error(`CDP ${task.method}: ${msg.error.message}`));
        else task.resolve(msg.result ?? {});
        return;
      }
      if (msg.method) {
        for (const fn of listeners.get(msg.method) ?? []) {
          try { fn(msg.params ?? {}, msg.sessionId); } catch { /* ignore listener err */ }
        }
      }
    });
  });
}

export async function launchHeadlessBrowser({
  executable,
  profileDir,
  downloadDir,
} = {}) {
  await mkdir(profileDir, { recursive: true });
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--disable-features=Translate,msEdgeSidebar',
    '--force-device-scale-factor=1',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  const proc = spawn(executable, args, { stdio: 'ignore', windowsHide: true, detached: false });
  let exited = false;
  let exitCode = null;
  let resolveExit;
  const exitPromise = new Promise(r => { resolveExit = r; });
  proc.once('close', code => {
    exited = true;
    exitCode = code;
    resolveExit();
  });
  proc.once('error', () => {
    exited = true;
    resolveExit();
  });

  let version;
  let browserConn;
  try {
    browserConn = await connectSocket(await waitForDevtools(profileDir));
    version = await browserConn.send('Browser.getVersion');
  } catch (err) {
    try { proc.kill('SIGKILL'); } catch {}
    await exitPromise;
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  if (downloadDir) {
    await mkdir(downloadDir, { recursive: true });
  }

  async function withPage({ url, width = 1440, height = 1000, downloadPath, waitForSelector: initialSelector }, fn) {
    const { targetId } = await browserConn.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browserConn.send('Target.attachToTarget', { targetId, flatten: true });
    const pageErrors = [];
    const consoleErrors = [];
    const requests = [];
    const responses = [];
    const downloadEvents = [];
    const requestMap = new Map();
    const downloadMap = new Map();

    const onException = (params, sid) => {
      if (sid !== sessionId) return;
      const desc = params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'Unknown page error';
      pageErrors.push(String(desc).slice(0, 500));
    };
    const onConsole = (params, sid) => {
      if (sid !== sessionId) return;
      if (params.type === 'error') {
        const text = (params.args ?? []).map(a => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push(text.slice(0, 500));
      }
    };
    const onRequest = (params, sid) => {
      if (sid !== sessionId) return;
      const entry = {
        requestId: params.requestId,
        method: params.request?.method ?? 'GET',
        url: params.request?.url ?? '',
        pathname: (() => { try { return new URL(params.request?.url).pathname; } catch { return ''; } })(),
        at: Date.now(),
      };
      requestMap.set(params.requestId, entry);
      requests.push(entry);
    };
    const onResponse = (params, sid) => {
      if (sid !== sessionId) return;
      const req = requestMap.get(params.requestId);
      responses.push({
        requestId: params.requestId,
        method: req?.method ?? '',
        url: params.response?.url ?? req?.url ?? '',
        pathname: (() => { try { return new URL(params.response?.url ?? '').pathname; } catch { return req?.pathname ?? ''; } })(),
        status: params.response?.status ?? 0,
        mimeType: params.response?.mimeType ?? '',
        at: Date.now(),
      });
    };
    const onDownloadBegin = params => {
      const entry = {
        event: 'downloadWillBegin',
        guid: params.guid,
        url: params.url ?? '',
        suggestedFilename: params.suggestedFilename ?? '',
        at: Date.now(),
      };
      downloadMap.set(params.guid, {
        guid: params.guid,
        suggestedFilename: params.suggestedFilename ?? '',
        url: params.url ?? '',
        state: 'started',
        filePath: null,
        receivedBytes: 0,
        totalBytes: 0,
      });
      downloadEvents.push(entry);
    };
    const onDownloadProgress = params => {
      const current = downloadMap.get(params.guid) ?? { guid: params.guid };
      current.state = params.state ?? current.state;
      current.receivedBytes = params.receivedBytes ?? current.receivedBytes ?? 0;
      current.totalBytes = params.totalBytes ?? current.totalBytes ?? 0;
      if (params.filePath) current.filePath = params.filePath;
      downloadMap.set(params.guid, current);
      downloadEvents.push({
        event: 'downloadProgress',
        guid: params.guid,
        state: params.state,
        receivedBytes: params.receivedBytes ?? 0,
        totalBytes: params.totalBytes ?? 0,
        filePath: params.filePath ?? null,
        at: Date.now(),
      });
    };

    browserConn.on('Runtime.exceptionThrown', onException);
    browserConn.on('Runtime.consoleAPICalled', onConsole);
    browserConn.on('Network.requestWillBeSent', onRequest);
    browserConn.on('Network.responseReceived', onResponse);
    browserConn.on('Browser.downloadWillBegin', onDownloadBegin);
    browserConn.on('Browser.downloadProgress', onDownloadProgress);

    try {
      await browserConn.send('Page.enable', {}, sessionId);
      await browserConn.send('Runtime.enable', {}, sessionId);
      await browserConn.send('Network.enable', {}, sessionId);
      if (downloadPath) {
        await mkdir(downloadPath, { recursive: true });
        await browserConn.send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath,
          eventsEnabled: true,
        });
      }
      await browserConn.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width <= 520,
      }, sessionId);

      const evaluate = async expression => {
        const res = await browserConn.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        }, sessionId);
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? expression);
        }
        return res.result?.value;
      };

      const waitFor = async (expression, timeoutMs = 8000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await evaluate(`Boolean(${expression})`)) return;
          await sleep(80);
        }
        throw new Error(`等待页面条件超时：${expression}`);
      };

      const waitForSelector = async (selector, timeoutMs = 8000) => {
        await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, timeoutMs);
      };

      const waitForDownload = async ({ filename, timeoutMs = 10000 } = {}) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          for (const item of downloadMap.values()) {
            const nameMatch = !filename || item.suggestedFilename === filename;
            if (nameMatch && item.state === 'completed') {
              const targetFile = item.filePath ?? (downloadPath && item.suggestedFilename ? join(downloadPath, item.suggestedFilename) : null);
              if (targetFile && existsSync(targetFile)) {
                return { ...item, filePath: targetFile };
              }
            }
            if (nameMatch && item.state === 'canceled') {
              throw new Error(`浏览器下载已取消：${item.suggestedFilename || item.guid}`);
            }
          }
          await sleep(80);
        }
        throw new Error(`等待浏览器下载完成超时（${filename ?? 'any'}）`);
      };

      const pointerClick = async (x, y) => {
        const cx = Math.round(x * 10) / 10;
        const cy = Math.round(y * 10) / 10;
        await browserConn.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: cx, y: cy, buttons: 0,
        }, sessionId);
        await browserConn.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, buttons: 1,
        }, sessionId);
        await browserConn.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, buttons: 0,
        }, sessionId);
      };

      const captureScreenshot = async (outPath, { fullPage = true } = {}) => {
        let clip;
        if (fullPage) {
          const metrics = await browserConn.send('Page.getLayoutMetrics', {}, sessionId);
          const size = metrics.cssContentSize ?? metrics.contentSize;
          clip = {
            x: 0, y: 0,
            width: Math.max(1, Math.ceil(size.width)),
            height: Math.max(1, Math.ceil(size.height)),
            scale: 1,
          };
        }
        const shot = await browserConn.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: fullPage,
          ...(clip ? { clip } : {}),
        }, sessionId);
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, Buffer.from(shot.data, 'base64'));
      };

      const navigation = await browserConn.send('Page.navigate', { url }, sessionId);
      if (navigation.errorText) throw new Error(`页面导航失败 ${new URL(url).origin} ${navigation.errorText}`);
      await waitFor(url === 'about:blank' ? "document.readyState === 'complete'" :
        "location.href !== 'about:blank' && document.readyState === 'complete'");
      await evaluate('document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => true);
      if (initialSelector) {
        await waitForSelector(initialSelector);
      }

      return await fn({
        sessionId,
        browserConn,
        evaluate,
        waitFor,
        waitForSelector,
        waitForDownload,
        pointerClick,
        captureScreenshot,
        sleep,
        getTelemetry: () => ({
          pageErrors: [...pageErrors],
          consoleErrors: [...consoleErrors],
          requests: [...requests],
          responses: [...responses],
          downloads: [...downloadMap.values()],
          downloadEvents: [...downloadEvents],
        }),
      });
    } finally {
      browserConn.off('Runtime.exceptionThrown', onException);
      browserConn.off('Runtime.consoleAPICalled', onConsole);
      browserConn.off('Network.requestWillBeSent', onRequest);
      browserConn.off('Network.responseReceived', onResponse);
      browserConn.off('Browser.downloadWillBegin', onDownloadBegin);
      browserConn.off('Browser.downloadProgress', onDownloadProgress);
      if (downloadPath) {
        await browserConn.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
      }
      await browserConn.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  async function close() {
    try { await browserConn.send('Browser.close'); } catch {}
    try { browserConn.close(); } catch {}
    await Promise.race([exitPromise, sleep(2500)]);
    if (!exited) {
      try { proc.kill('SIGKILL'); } catch {}
      await Promise.race([exitPromise, sleep(2500)]);
    }
    let profileRemoved = false;
    for (let i = 0; i < 6; i++) {
      try {
        await rm(profileDir, { recursive: true, force: true });
        profileRemoved = true;
        break;
      } catch {
        await sleep(150);
      }
    }
    return {
      terminationConfirmed: exited,
      exitCode,
      profileRemoved,
    };
  }

  return {
    browserVersion: version?.product ?? 'unknown',
    withPage,
    close,
  };
}
