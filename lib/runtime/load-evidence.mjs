import { expandApiPaths } from '../spec-paths.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseLoadTarget, runLoadCheck } from './load-check.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const traceFile = 'evidence/load-samples.json';
const reportFile = 'docs/load-report.json';
const requireValue = (ok, reason) => { if (!ok) throw new Error('压测核验失败，' + reason); };

export function loadContract(spec, apis, fixture) {
  spec = expandApiPaths(spec);
  const { method, path, headers = {}, responseIdPath } = fixture;
  requireValue(apis.some(a => a.method === method && a.path === path), '请求必须对应规格接口');
  const idempotent = apis.filter(a => a.method === 'POST' && spec.split(/\r?\n/).some(line =>
    line.includes(a.method + ' ' + a.path) && /Idempotency-Key/i.test(line)));
  if (idempotent.length === 1 && /(?:创建|申请|提交)接口(?:响应|\s*P95)/.test(spec)) {
    requireValue(method === 'POST' && path === idempotent[0].path, '不能用其他路由替代规格中的幂等创建接口');
  }
  const declarations = spec.split(/\r?\n/).filter(line => line.includes(method + ' ' + path));
  const declaration = declarations.find(line => line.split(method + ' ' + path)[1]?.match(/^(?:$|[^\w/{}:-])/)) || '';
  const success = declaration.match(/(?:成功|返回)[^。\n]*?\b(2\d\d)\b/);
  const fields = declaration.match(/返回[^{。\n]*\{([^{}]+)\}/)?.[1]?.split(/[,，]/).map(s => s.trim());
  const key = new Headers(headers).get('idempotency-key');
  const keyed = /Idempotency-Key/i.test(declaration) || Boolean(key);
  if (keyed) {
    requireValue(key?.includes('{{client}}'), '幂等键须包含 {{client}}');
    requireValue(JSON.stringify(fixture.body ?? {}).includes('{{client}}') ||
      Object.entries(headers).some(([k,v]) => k.toLowerCase() !== 'idempotency-key' && String(v).includes('{{client}}')),
    '请按 {{client}} 区分用户或业务数据，不能只换幂等键');
  }
  const declaredId = keyed && fields?.find(f => /^(?:id|[a-zA-Z_]\w*Id)$/.test(f));
  const idPath = declaredId || responseIdPath || null;
  if (keyed || idPath) requireValue(typeof idPath === 'string' && /^[\w-]+(?:\.[\w-]+)*$/.test(idPath),
    '在 tests/load-request.json 提供 responseIdPath，指向重放应保持不变的响应主键');
  return { method, path, status: success ? Number(success[1]) : null, idPath };
}

export async function sourceDigest(executor) {
  const entries = [];
  for (const file of (await executor.listFiles()).filter(f => /^(?:src\/|public\/|lib\/|tests?\/|package(?:-lock)?\.json$)/.test(f))) {
    entries.push([file, digest(await readFile(executor.resolveSafePath(file).fullPath))]);
  }
  return digest(JSON.stringify(entries));
}

export function responseIdentity(response, idPath) {
  let body;
  try { body = JSON.parse(response); } catch { throw new Error('接口响应不是 JSON'); }
  const id = idPath.split('.').reduce((value, key) => value != null && Object.hasOwn(value,key) ? value[key] : undefined, body);
  requireValue(Number.isSafeInteger(id) || (typeof id === 'string' && id.trim()), '响应缺少有效主键 ' + idPath);
  return id;
}

// HTTP errors from the transport may include a body excerpt. Never forward
// user data to subsequent repair prompts, logs or the defect ledger.
async function measure(url, target, fixture, signal, record, headersForClient) {
  try {
    return await runLoadCheck(url, target, fixture, signal, record, headersForClient);
  } catch (error) {
    if (/^压测 .*返回 HTTP \d+，/.test(error.message)) throw new Error(error.message.split('，')[0]);
    throw error;
  }
}

// Keep only equivalence classes for response IDs. Never log headers, payloads or the IDs themselves.
function sampleRecorder(contract, samples) {
  const ids = new Map(), users = new Map();
  return ({ client, startMs, elapsedMs, status, reused, response }) => {
    if (contract.status) requireValue(status === contract.status, '期望 HTTP ' + contract.status + '，实际 ' + status);
    let token = null;
    if (contract.idPath) {
      const id = responseIdentity(response, contract.idPath);
      if (!ids.has(id)) ids.set(id, ids.size + 1);
      token = ids.get(id);
      requireValue(!users.has(client) || users.get(client) === token, '同一客户端重放返回了不同主键');
      requireValue(users.has(client) || ids.size > users.size, '不同客户端共用了同一主键');
      users.set(client,token);
    }
    samples.push([client, startMs, elapsedMs, status, reused, token]);
  };
}

export function auditSamples(report, samples, target, contract) {
  const { clients, durationMs, p95Ms } = target;
  requireValue(report.clients === clients && report.durationMs === durationMs && report.p95Ms === p95Ms &&
    Number.isFinite(report.elapsedMs) && report.elapsedMs >= durationMs, '目标或持续时间不符');
  requireValue(report.requests === samples.length && samples.length > 0, '样本数量不符');
  const counts = Array(clients).fill(0), ends = Array(clients).fill(0);
  const ids = new Map(), statuses = {}, times = [];
  let reused = 0;
  for (const [client, start, ms, status, reuse, token] of samples) {
    const index = client - 1;
    requireValue(Number.isInteger(client) && index >= 0 && index < clients &&
      Number.isFinite(start) && start >= 0 && start + 0.001 >= ends[index] &&
      Number.isFinite(ms) && ms >= 0 && ms < 5000 && start + ms <= report.elapsedMs + 1, '请求时间或用户异常');
    // An execution can't claim the whole interval with a handful of requests
    // at startup. Allow one cadence tick plus the existing request timeout.
    requireValue(start - ends[index] <= 6000, '用户请求序列中断超过一个节拍和请求超时');
    requireValue(Number.isInteger(status) && status >= 200 && status < 300 &&
      (!contract.status || status === contract.status), '响应状态不符');
    if (contract.idPath) {
      requireValue(Number.isInteger(token) && token > 0 && (!ids.has(client) || ids.get(client) === token), '重放主键不一致');
      ids.set(client, token);
    }
    ends[index] = start + ms;
    counts[index]++;
    statuses[status] = (statuses[status] || 0) + 1;
    times.push(ms);
    if (reuse) reused++;
  }
  requireValue(ends.every(t => durationMs - t <= 6000), '用户请求未持续至测量结束');
  const uniqueIds = new Set(ids.values()).size;
  requireValue(!contract.idPath || uniqueIds === clients, '客户端主键重复');
  requireValue(counts.every(n => n >= (contract.idPath ? 2 : 1)), '存在未执行请求或未完成重放的用户');
  requireValue(report.reusedConnections === reused && JSON.stringify(statuses) === JSON.stringify(report.statuses), '状态或连接统计不符');
  times.sort((a,b) => a - b);
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  requireValue(report.observedP95Ms === +p95.toFixed(3) && report.passed === (p95 <= p95Ms) &&
    report.maxMs === +times.at(-1).toFixed(3), 'P95、最大值或结论不符');
  return { verifiedRequests: times.length, perClient: counts, uniqueIds, aboveTarget: times.filter(t => t > p95Ms).length };
}

export async function verifyLoadEvidence(executor, target, report) {
  const trace = await executor.readFileSafe(traceFile);
  requireValue(JSON.stringify(JSON.parse(await executor.readFileSafe(reportFile))) === JSON.stringify(report), '压测报告已变化');
  requireValue(report.passed && digest(trace) === report.sampleSha256, '压测未通过或样本摘要不一致');
  const { samples, sourceSha256 } = JSON.parse(trace);
  requireValue(sourceSha256 === report.sourceSha256 && sourceSha256 === await sourceDigest(executor), '被测代码或夹具已变化');
  const audit = auditSamples(report, samples, target, report.contract);
  requireValue(JSON.stringify(audit) === JSON.stringify(report.audit), '样本复算和报告不一致');
  return audit;
}

export async function runMeasuredLoad({ executor, url, spec, apis, signal, preflight = false, progress, headersForClient }) {
  const target = parseLoadTarget(spec);
  if (!target) return null;
  const fixture = JSON.parse(await executor.readFileSafe('tests/load-request.json'));
  const contract = loadContract(spec, apis, fixture);
  const samples = [];
  const record = sampleRecorder(contract, samples);
  if (preflight) {
    // Use a second pass even if opening all sockets took longer than a tick.
    for (let pass = 0; pass < 2; pass++) {
      await measure(url, { ...target, durationMs: 1000 }, fixture, signal, record, headersForClient);
    }
    const counts = Array(target.clients).fill(0);
    for (const [client] of samples) counts[client - 1]++;
    requireValue(counts.every(n => n >= 2), '存在未完成首次请求或重放的预检用户');
    return { contract, requests: samples.length };
  }
  const sourceSha256 = await sourceDigest(executor);
  const beganAt = new Date().toISOString();
  const delay = monitorEventLoopDelay({ resolution: 50 });
  const intervals = [];
  let last = 0;
  const snapshot = () => {
    if (last === samples.length) return;
    const times = samples.slice(last).map(s => s[2]).sort((a,b) => a-b);
    last = samples.length;
    const row = { at: new Date().toISOString(), count: times.length, total: last,
      p95Ms: +times[Math.ceil(times.length * 0.95) - 1].toFixed(3),
      timerP95Ms: +(delay.percentile(95) / 1e6).toFixed(2), timerMaxMs: +(delay.max / 1e6).toFixed(2) };
    intervals.push(row);
    delay.reset();
    progress?.(row);
  };
  delay.enable();
  const timer = setInterval(snapshot, 60000);
  let measured;
  try {
    measured = await measure(url, target, fixture, signal, record, headersForClient);
  } catch (error) {
    await executor.writeFileSafe('docs/load-interrupted.json', JSON.stringify({
      ...target, beganAt, completed: false, passed: false, sourceSha256, requests: samples.length, intervals, samples,
    }));
    throw error;
  } finally {
    clearInterval(timer);
    snapshot();
    delay.disable();
  }
  const audit = auditSamples(measured, samples, target, contract);
  requireValue(sourceSha256 === await sourceDigest(executor), '测试期间被测代码或夹具已变化');
  const trace = JSON.stringify({ sourceSha256, columns: ['client','startMs','elapsedMs','status','reused','idGroup'], samples });
  const report = { ...measured, contract, audit, beganAt, endedAt: new Date().toISOString(),
    sourceSha256, sampleSha256: digest(trace), requestTimeoutMs: 5000, timerResolutionMs: 50, intervals };
  await executor.writeFileSafe(traceFile, trace);
  await executor.writeFileSafe(reportFile, JSON.stringify(report, null, 2));
  return report;
}
