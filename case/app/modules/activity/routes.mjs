// 活动管理 · 活动接口（GET /api/activities、GET /api/activities/:id、POST /api/activities）
function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  throw error;
}

function decodeId(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, '活动编号编码无效', 'E_ACTIVITY_ID');
  }
}

export function handleActivityApi({method, pathname, user, body, services}) {
  const {activities} = services;

  if (pathname === '/api/activities') {
    if (method === 'GET') {
      return {status: 200, body: {activities: activities.list(), quotaVersion: services.quota.version}};
    }
    if (method === 'POST') {
      if (user?.role !== 'organizer') httpError(403, '仅组织者可以配置活动', 'E_ACTIVITY_FORBIDDEN');
      const activity = activities.create({...body, organizerId: user.id});
      return {status: 201, body: activity};
    }
    return {status: 405, body: {error: {code: 'E_METHOD', message: '活动接口只支持 GET 或 POST'}}};
  }

  const match = /^\/api\/activities\/([^/]+)$/.exec(pathname);
  if (match) {
    if (method !== 'GET') {
      return {status: 405, body: {error: {code: 'E_METHOD', message: '活动详情只支持 GET'}}};
    }
    return {status: 200, body: activities.get(decodeId(match[1]))};
  }

  return null;
}
