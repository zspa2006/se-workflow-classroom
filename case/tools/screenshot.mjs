// 用 Chrome DevTools Protocol 截图：支持视口/整页、窄屏模拟与页面内点击。
import {spawn} from 'node:child_process';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

const chromePath = process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
let portSeed = 9200 + Math.floor(Math.random() * 300);

async function waitForDevtools(port, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // 浏览器尚未启动完成。
    }
    await sleep(120);
  }
  throw new Error('等待 Chrome DevTools 端口超时');
}

function connect(webSocketUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketUrl);
    const pending = new Map();
    const listeners = new Map();
    let sequence = 0;

    socket.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((resolveSend, rejectSend) => {
            const id = ++sequence;
            pending.set(id, {resolve: resolveSend, reject: rejectSend});
            socket.send(JSON.stringify({id, method, params}));
          });
        },
        on(event, listener) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(listener);
        },
        close() {
          socket.close();
        },
      });
    });
    socket.addEventListener('error', () => reject(new Error('Chrome WebSocket 连接失败')));
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        const task = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) task.reject(new Error(message.error.message));
        else task.resolve(message.result);
        return;
      }
      for (const listener of listeners.get(message.method) ?? []) listener(message.params);
    });
  });
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
  if (result.exceptionDetails) throw new Error(`页面执行失败：${expression}`);
  return result.result?.value;
}

async function waitFor(client, expression, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(client, `Boolean(${expression})`)) return;
    await sleep(120);
  }
  throw new Error(`等待页面元素超时：${expression}`);
}

export async function openChrome() {
  const port = portSeed++;
  const profile = join(tmpdir(), `campus-shots-${Date.now()}-${port}`);
  await mkdir(profile, {recursive: true});
  const chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank',
  ], {stdio: 'ignore'});
  await waitForDevtools(port);
  return {
    async capture(options) {
      const targetResponse = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'});
      if (!targetResponse.ok) throw new Error(`创建页面失败：${targetResponse.status}`);
      const target = await targetResponse.json();
      const client = await connect(target.webSocketDebuggerUrl);
      try {
        await client.send('Page.enable');
        await client.send('Runtime.enable');
        await client.send('Emulation.setDeviceMetricsOverride', {
          width: options.width,
          height: options.height,
          deviceScaleFactor: options.scale ?? 1,
          mobile: Boolean(options.mobile),
        });
        await client.send('Page.navigate', {url: options.url});
        await sleep(options.settle ?? 900);
        if (options.waitFor) await waitFor(client, options.waitFor);
        if (options.action) {
          await options.action({
            client,
            evaluate: expression => evaluate(client, expression),
            waitFor: (expression, timeout) => waitFor(client, expression, timeout),
            sleep,
          });
          await sleep(options.actionSettle ?? 1200);
        }
        let clip;
        if (options.fullPage !== false) {
          const metrics = await client.send('Page.getLayoutMetrics');
          const size = metrics.cssContentSize ?? metrics.contentSize;
          clip = {x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1};
        }
        const shot = await client.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: options.fullPage !== false,
          ...(clip ? {clip} : {}),
        });
        await mkdir(dirname(options.out), {recursive: true});
        await writeFile(options.out, Buffer.from(shot.data, 'base64'));
      } finally {
        client.close();
        await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
      }
    },
    async close() {
      chrome.kill();
      await sleep(300);
      await rm(profile, {recursive: true, force: true}).catch(() => {});
    },
  };
}
