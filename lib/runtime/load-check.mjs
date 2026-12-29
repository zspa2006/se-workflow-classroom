import { Agent, request } from 'node:http';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

// Only an explicit concurrency, duration and P95 bound starts the local load test.
export function parseLoadTarget(spec) {
  const m = spec.match(/(\d+)\s*个?并发用户持续\s*(\d+)\s*分钟[^\n。]*?P95[^\n。]*?(?:不超过|≤|<=)\s*(\d+)\s*毫秒/i);
  if (!m) return null;
  const [, clients, minutes, p95Ms] = m.map(Number);
  if (clients < 1 || clients > 50 || minutes < 1 || minutes > 20 || p95Ms < 1) {
    throw new Error('本机压测范围为 1–50 并发、1–20 分钟，P95 目标须为正数');
  }
  return { clients, durationMs: minutes * 60000, p95Ms };
}

export function loadFixtureRule(target) {
  if (!target) return '';
  return `另写 tests/load-request.json，内容为 {"method":"POST","path":"规格指定被压测的创建接口路径","headers":{},"body":{}}，填入可真实成功的模拟身份、幂等头及固定请求体。用占位符 {{client}}（使用无前导零十进制整数 1 到 ${target.clients}，严禁 padStart）区分每个客户端的身份、业务主键和幂等键；服务入口启动时准备全部对应的模拟数据，保证每个客户端首次创建和随后同参幂等重放均为 2xx。不要在单测内压测。`;
}

// Each virtual user owns a persistent HTTP connection. Time the complete exchange,
// including connection setup, socket queuing and consumption of the response body.
function exchange(options, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request({ ...options, signal }, res => {
      let response = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { response += chunk; });
      res.on('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, response, reused: req.reusedSocket }));
    });
    const deadline = setTimeout(() => req.destroy(new Error('压测请求超时（5000 ms）')), 5000);
    req.once('error', reject);
    req.once('close', () => clearTimeout(deadline));
    req.end(body);
  });
}

export async function runLoadCheck(url, target, fixture, signal, onSample, headersForClient) {
  const { clients, durationMs, p95Ms } = target;
  const requests = Array.from({ length: clients }, (_, index) => {
    const { method, path, headers, body } = JSON.parse(JSON.stringify(fixture).replaceAll('{{client}}', String(index + 1)));
    const endpoint = new URL(path, url);
    if (endpoint.origin !== url || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' ||
        endpoint.username || endpoint.password || !path.startsWith('/') || !['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
      throw new Error('压测请求必须使用被验收服务的本地接口');
    }
    const payload = method === 'GET' ? undefined : JSON.stringify(body);
    const fields = new Headers({ 'content-type': 'application/json', ...headers, ...headersForClient?.(index + 1) });
    for (const key of ['host', 'connection', 'transfer-encoding', 'content-length', 'upgrade', 'expect']) fields.delete(key);
    if (payload !== undefined) fields.set('content-length', String(Buffer.byteLength(payload)));
    return { client: index + 1, payload, options: { method, hostname: endpoint.hostname, port: endpoint.port,
      path: endpoint.pathname + endpoint.search, headers: Object.fromEntries(fields) } };
  });
  const durations = [];
  const statuses = {};
  let reusedConnections = 0;
  const cancel = new AbortController();
  const stop = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
  setMaxListeners(2 * clients + 2, stop);
  const agents = requests.map(() => new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 }));
  const start = performance.now();
  const end = start + durationMs;
  try {
    await Promise.all(requests.map(async ({ client, payload, options }, i) => {
      options.agent = agents[i];
      let next = start;
      while (performance.now() < end) {
        stop.throwIfAborted();
        const t = performance.now();
        const { status, response, reused } = await exchange(options, payload, stop);
        const elapsed = performance.now() - t;
        if (elapsed >= 5000) throw new Error('压测请求超时（5000 ms）');
        statuses[status] = (statuses[status] ?? 0) + 1;
        if (status < 200 || status >= 300) throw new Error(`压测 ${options.method} ${options.path} 返回 HTTP ${status}，${response.slice(0, 160)}`);
        if (reused) reusedConnections++;
        durations.push(elapsed);
        onSample?.({ client, startMs: t - start, elapsedMs: elapsed, status, reused, response });
        // Align with the original cadence, without replaying missed ticks in a burst.
        next += 1000;
        const now = performance.now();
        if (next < now) next = now;
        const wait = Math.min(end, next) - now;
        if (wait > 0) await sleep(Math.ceil(wait), undefined, { signal: stop });
      }
    }));
  } finally {
    cancel.abort();
    for (const agent of agents) agent.destroy();
  }
  durations.sort((a, b) => a - b);
  if (!durations.length) throw new Error('压测没有完成请求');
  const percentile = p => durations[Math.ceil(durations.length * p) - 1];
  const p95 = percentile(0.95);
  return { ...target, elapsedMs: Math.round(performance.now() - start), requests: durations.length,
    statuses, reusedConnections, observedP50Ms: +percentile(0.50).toFixed(3), observedP95Ms: +p95.toFixed(3),
    observedP99Ms: +percentile(0.99).toFixed(3), maxMs: +durations.at(-1).toFixed(3), passed: p95 <= p95Ms };
}
