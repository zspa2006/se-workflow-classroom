import { setTimeout as sleep } from 'node:timers/promises';

// Only an explicit concurrency, duration and P95 bound starts the local load test.
export function parseLoadTarget(spec) {
  const m = spec.match(/(\d+)\s*个?并发用户持续\s*(\d+)\s*分钟[^\n。]*?P95[^\n。]*?不超过\s*(\d+)\s*毫秒/i);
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

export async function runLoadCheck(url, target, fixture, signal) {
  const { clients, durationMs, p95Ms } = target;
  const requests = Array.from({ length: clients }, (_, index) => {
    const { method, path, headers, body } = JSON.parse(JSON.stringify(fixture).replaceAll('{{client}}', String(index + 1)));
    const endpoint = new URL(path, url);
    if (endpoint.origin !== url || !path.startsWith('/') || !['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
      throw new Error('压测请求必须使用被验收服务的本地接口');
    }
    return { endpoint, init: { method, headers: { 'content-type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body), redirect: 'error' } };
  });
  const durations = [];
  const statuses = {};
  const start = performance.now();
  // One request per virtual user per second, bounded to the local service.
  await Promise.all(requests.map(async ({ endpoint, init }) => {
    while (performance.now() - start < durationMs) {
      signal.throwIfAborted();
      const t = performance.now();
      const res = await fetch(endpoint, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      const response = await res.text();
      statuses[res.status] = (statuses[res.status] ?? 0) + 1;
      if (!res.ok) throw new Error(`压测 ${init.method} ${endpoint.pathname} 返回 HTTP ${res.status}，${response.slice(0, 160)}`);
      const elapsed = performance.now() - t;
      durations.push(elapsed);
      await sleep(Math.max(0, 1000 - elapsed), undefined, { signal });
    }
  }));
  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
  return { ...target, elapsedMs: Math.round(performance.now() - start), requests: durations.length,
    statuses, observedP95Ms: Number(p95.toFixed(3)), passed: p95 <= p95Ms };
}
