// Preloaded only in the independent node:test suite. Record completed HTTP
// exchanges by contract index. Never persist IDs, query strings, headers or bodies.
import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';

const { file, routes } = JSON.parse(process.env.SE_WORKFLOW_HTTP_OBSERVER);
if (process.env.NODE_TEST_CONTEXT) delete process.env.SE_WORKFLOW_HTTP_OBSERVER;
const patterns = routes.map(({ path }) => path.split('/'));
const seen = new Set();
subscribe('http.server.response.finish', ({ request, response }) => {
  const parts = request.url.split('?')[0].split('/');
  const matches = patterns.map((pattern, index) => {
    if (routes[index].method !== request.method || pattern.length !== parts.length) return -1;
    let score = 0;
    for (let i = 0; i < pattern.length; i++) {
      if (/^(?:\{[^{}]+\}|:[\w-]+)$/.test(pattern[i])) {
        if (!parts[i]) return -1;
      } else if (pattern[i] === parts[i]) score++;
      else return -1;
    }
    return score;
  });
  const best = Math.max(...matches);
  if (best < 0) return;
  const key = matches.indexOf(best) + ' ' + response.statusCode;
  if (seen.has(key)) return;
  seen.add(key);
  appendFileSync(file, key + '\n');
});
