import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Honor an enabled Windows loopback proxy for DeepSeek only. Never change
// process-wide proxy settings or the localhost requests made by the test runner.
export function localHttpsProxy(settings) {
  if (!/ProxyEnable\s+REG_DWORD\s+0x1\s*$/im.test(settings)) return '';
  const value = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(settings)?.[1].trim();
  if (!value) return '';
  const address = value.includes('=')
    ? value.split(';').map(s => s.trim()).find(s => /^https=/i.test(s))?.slice(6)
    : value;
  if (!address || !/^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i.test(address)) return '';
  try { return new URL(address.includes('://') ? address : 'http://' + address).origin; }
  catch { return ''; }
}

function windowsProxy() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return '';
  try {
    const exe = join(process.env.SystemRoot, 'System32', 'reg.exe');
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    return localHttpsProxy(['ProxyEnable', 'ProxyServer'].map(name =>
      execFileSync(exe, ['query', key, '/v', name], {
        windowsHide: true, encoding: 'utf8', timeout: 1500, stdio: ['ignore','pipe','ignore'],
      })).join('\n'));
  } catch { return ''; }
}

let cached;
function modelDispatcher() {
  if (cached && Date.now() < cached.until) return cached.agent;
  const env = process.env;
  const proxy = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || windowsProxy();
  if (cached?.proxy !== proxy) {
    let agent;
    if (proxy) {
      const { EnvHttpProxyAgent } = createRequire(import.meta.url)('undici');
      agent = new EnvHttpProxyAgent({ httpsProxy: proxy });
    }
    cached?.agent?.close().catch(() => {});
    cached = { proxy, agent };
  }
  cached.until = Date.now() + 30000;
  return cached.agent;
}

export async function modelFetch(url, options) {
  if (new URL(url).origin !== 'https://api.deepseek.com') return fetch(url, options);
  let dispatcher;
  try {
    dispatcher = modelDispatcher();
  } catch {
    throw new Error('无法初始化 DeepSeek 代理，请检查代理地址并在工作台根目录执行 npm ci。');
  }
  try {
    return await fetch(url, { ...options, redirect: 'error', dispatcher });
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    const code = err.cause?.code;
    const detail = /^[A-Z_0-9]{2,48}$/.test(code) ? ' (' + code + ')' : '';
    const reason = /TIMEOUT|ETIMEDOUT/.test(code) ? '连接超时' : '无法连接';
    throw new Error('DeepSeek ' + reason + detail + (dispatcher
      ? '，请检查代理服务及网络连接。' : '，请检查网络和 HTTPS_PROXY 设置。'), {cause: err});
  }
}
