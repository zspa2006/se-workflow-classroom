// 报名管理 · 接口（报名提交、名单、CSV）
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

function requireStudent(user) {
  if (!user || user.role !== 'student') httpError(403, '只有学生可以提交报名', 'E_REGISTRATION_FORBIDDEN');
}

export function createRegistrationApi({activities, service, roster}) {
  return function handleRegistrationApi({method, pathname, user, body}) {
    const csv = /^\/api\/activities\/([^/]+)\/registrations\.csv$/.exec(pathname);
    if (csv) {
      if (method !== 'GET') return {status: 405, body: {error: {code: 'E_METHOD', message: 'CSV 导出只支持 GET'}}};
      const activityId = decodeId(csv[1]);
      const text = roster.csv(activityId, user);
      return {
        status: 200,
        body: text,
        contentType: 'text/csv; charset=utf-8',
        filename: `${activityId}-registrations.csv`,
      };
    }

    const list = /^\/api\/activities\/([^/]+)\/registrations$/.exec(pathname);
    if (!list) return null;
    const activityId = decodeId(list[1]);

    if (method === 'GET') {
      return {status: 200, body: roster.list(activityId, user)};
    }

    if (method === 'POST') {
      const activity = activities.get(activityId);
      requireStudent(user);
      if (body?.studentId !== undefined && body.studentId !== user.id) {
        httpError(403, '只能以本人学号报名', 'E_REGISTRATION_IDENTITY');
      }
      const outcome = service.register({activityId: activity.id, studentId: user.id});
      return {status: outcome.result === 'reserved' ? 201 : 200, body: {...outcome, activity: activities.get(activity.id)}};
    }

    return {status: 405, body: {error: {code: 'E_METHOD', message: '报名接口只支持 GET 或 POST'}}};
  };
}
