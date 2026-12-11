// 校园活动报名 · 案例应用服务
// 页面静态资源 + 活动/报名 JSON 接口；报名模块存在时才挂载报名接口（D1 可先行启动）。
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {extname, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createQuotaStore} from './modules/activity/quota-store.mjs';
import {createActivityService} from './modules/activity/activity-service.mjs';
import {handleActivityApi} from './modules/activity/routes.mjs';
import {seedActivities} from './data/seed.mjs';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  response.end(text);
}

function readUser(request) {
  const id = request.headers['x-user-id'];
  const role = request.headers['x-user-role'];
  if (typeof id !== 'string' || !id.trim()) return null;
  return {id: id.trim(), role: role === 'organizer' ? 'organizer' : 'student'};
}

async function readBody(request) {
  if (request.method === 'GET' || request.method === 'HEAD') return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) throw httpError(413, '请求体不能超过 64 KB', 'E_BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(400, '请求体必须是 JSON', 'E_BODY_JSON');
  }
}

async function serveStatic(pathname, response) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return false;
  }
  const root = resolve(publicDir);
  const target = resolve(root, decoded);
  if (target !== root && !target.startsWith(root + sep)) return false;
  let data;
  try {
    data = await readFile(target);
  } catch {
    return false;
  }
  response.writeHead(200, {
    'content-type': contentTypes[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-store',
  });
  response.end(data);
  return true;
}

async function loadRegistrationModule(services) {
  const entry = new URL('./modules/registration/index.mjs', import.meta.url);
  if (!existsSync(entry)) return null;
  const {createRegistrationModule} = await import(entry);
  return createRegistrationModule(services);
}

export async function createCampusServer({port = 8787, host = '127.0.0.1', seed = true} = {}) {
  const quota = createQuotaStore();
  const activities = createActivityService({quota});
  if (seed) for (const activity of seedActivities) activities.create(activity);
  const services = {quota, activities};
  const registration = await loadRegistrationModule(services);

  const handleApi = async request => {
    const url = new URL(request.url, 'http://localhost');
    const body = await readBody(request);
    const context = {method: request.method, pathname: url.pathname, user: readUser(request), body, services};
    const activityResponse = await handleActivityApi(context);
    if (activityResponse) return activityResponse;
    if (registration) return registration.handleApi(context);
    return null;
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const result = await handleApi(request);
        if (!result) throw httpError(404, `接口不存在：${request.method} ${url.pathname}`, 'E_API_NOT_FOUND');
        if (typeof result.body === 'string') {
          const headers = {'content-type': result.contentType ?? 'text/plain; charset=utf-8', 'cache-control': 'no-store'};
          if (result.filename) headers['content-disposition'] = `attachment; filename="${result.filename}"`;
          response.writeHead(result.status ?? 200, headers);
          response.end(result.body);
        } else {
          sendJson(response, result.status ?? 200, result.body ?? {});
        }
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (await serveStatic(url.pathname, response)) return;
      }
      response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
      response.end('未找到页面');
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      sendJson(response, status, {
        error: {code: error?.code ?? 'E_INTERNAL', message: error?.message ?? '服务内部错误'},
      });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  return {
    server,
    services,
    registration,
    host,
    port: address.port,
    url: `http://${host}:${address.port}`,
    close: () => new Promise((resolveClose, rejectClose) =>
      server.close(error => (error ? rejectClose(error) : resolveClose()))),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT ?? 8787);
  const app = await createCampusServer({port});
  console.log(`校园活动报名案例应用已启动：${app.url}`);
  console.log('学生身份：X-User-Id=2026001；组织者身份：X-User-Id=T1001、X-User-Role=organizer');
}
