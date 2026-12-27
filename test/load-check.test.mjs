import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { runLoadCheck } from '../lib/runtime/load-check.mjs';

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

const target = { clients: 2, durationMs: 2400, p95Ms: 500 };
const fixture = { method: 'POST', path: '/submit?test=1', headers: { 'x-user': '{{client}}' },
  body: { id: '客户-{{client}}' } };

test('每用户复用独立连接，完整读取延迟返回的响应体并统计所有请求', async t => {
  const received = [];
  const url = await loopback(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ client: Number(req.headers['x-user']), socket: req.socket,
      url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(201);
    res.write('part');
    await sleep(35);
    res.end('2');
  });
  const samples = [];
  const result = await runLoadCheck(url, { ...target, p95Ms: 10 }, fixture, undefined, s => samples.push(s));
  assert.equal(result.requests, received.length);
  assert.equal(samples.length, result.requests);
  assert.equal(result.statuses[201], result.requests);
  assert.ok(result.elapsedMs >= target.durationMs);
  assert.equal(result.reusedConnections, result.requests - target.clients);
  assert.ok(samples.every(s => s.elapsedMs >= 25 && s.response === 'part2'));
  assert.equal(result.passed, false);
  const timings = samples.map(s => s.elapsedMs).sort((a,b) => a-b);
  assert.equal(result.observedP95Ms, +timings[Math.ceil(timings.length * .95) - 1].toFixed(3));
  assert.equal(new Set(received.map(r => r.socket)).size, target.clients);
  for (const client of [1, 2]) {
    const own = received.filter(r => r.client === client);
    assert.ok(own.length >= 2);
    assert.equal(new Set(own.map(r => r.socket)).size, 1);
    assert.ok(own.every(r => r.url === fixture.path && r.body.id === '客户-' + client));
  }
});

test('拒绝非本机目标与跳转，某用户失败后取消其余压测请求', async t => {
  await assert.rejects(runLoadCheck('http://example.invalid', target, fixture), /本地接口/);
  const url = await loopback(t, (req, res) => {
    if (req.headers['x-user'] === '1') {
      res.writeHead(302, { location: '/elsewhere' });
      res.end('redirect');
    }
  });
  await assert.rejects(runLoadCheck(url, target, fixture), /HTTP 302.*redirect/);
});

test('服务已发送响应头但响应体挂起时仍受五秒上限保护', async t => {
  const url = await loopback(t, (req, res) => res.write('pending'));
  const start = performance.now();
  await assert.rejects(runLoadCheck(url, { ...target, clients: 1 }, fixture), /5000 ms/);
  assert.ok(performance.now() - start >= 4900);
});

test('外部取消可以打断正在读取的请求', async t => {
  const controller = new AbortController();
  const url = await loopback(t, (req, res) => {
    res.write('pending');
    controller.abort();
  });
  await assert.rejects(runLoadCheck(url, target, fixture, controller.signal), { name: 'AbortError' });
});
