// 每个任务的真实自检：直接 import 工作区里刚交付的文件，按修订版断言接口行为。
import strict from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

let counter = 0;

async function load(workspace, relativePath) {
  counter += 1;
  const url = pathToFileURL(join(workspace, relativePath)).href;
  return import(`${url}?selfcheck=${process.pid}-${Date.now()}-${counter}`);
}

function outcome(value) {
  return typeof value === 'string' ? value : value?.result;
}

function display(value) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function headers(user) {
  return user ? {'x-user-id': user.id, 'x-user-role': user.role} : {};
}

async function request(base, path, {user, method = 'GET', body, accept} = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {...headers(user), ...(body === undefined ? {} : {'content-type': 'application/json'}), ...(accept ? {accept} : {})},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get('content-type') ?? '';
  const payload = type.includes('json') ? await response.json() : await response.text();
  return {status: response.status, payload, type, response};
}

async function buildActivityFixtures(workspace, options) {
  const {createQuotaStore} = await load(workspace, 'modules/activity/quota-store.mjs');
  const {createActivityService} = await load(workspace, 'modules/activity/activity-service.mjs');
  const quota = createQuotaStore();
  const activities = createActivityService({quota});
  const activity = activities.create({
    id: options.id ?? 'ACT-LOCAL',
    title: options.title ?? '自检活动',
    startAt: options.startAt ?? '2026-12-30T10:00:00+08:00',
    capacity: options.capacity ?? 3,
    organizerId: options.organizerId ?? 'T1001',
  });
  return {quota, activities, activity};
}

async function checkQuotaStore({workspace, revision, assert: check}) {
  const {createQuotaStore} = await load(workspace, 'modules/activity/quota-store.mjs');
  const store = createQuotaStore();
  store.create('ACT-Q1', 3);

  await check('创建名额后剩余 3', () => {
    strict.equal(store.read('ACT-Q1').remaining, 3);
    return 'read(ACT-Q1).remaining = 3';
  });

  const first = store.reserve('ACT-Q1', '2026001');
  await check('首次占用返回 reserved 并扣减 1', () => {
    strict.equal(outcome(first), 'reserved');
    strict.equal(store.read('ACT-Q1').remaining, 2);
    return `reserve -> ${display(first)}；remaining = 2`;
  });

  const duplicate = store.reserve('ACT-Q1', '2026001');
  await check('同一学号重复占用返回 duplicate 且不再扣减', () => {
    strict.equal(outcome(duplicate), 'duplicate');
    strict.equal(store.read('ACT-Q1').remaining, 2);
    return `reserve -> ${display(duplicate)}；remaining = 2`;
  });

  const raceStore = createQuotaStore();
  raceStore.create('ACT-RACE', 1);
  const race = await Promise.all(
    Array.from({length: 8}, (_, index) => Promise.resolve().then(() => raceStore.reserve('ACT-RACE', `S${index}`))),
  );
  await check('8 次并发申请最后一个名额只有 1 次 reserved（AC-02）', () => {
    strict.equal(race.map(outcome).filter(value => value === 'reserved').length, 1);
    strict.equal(raceStore.read('ACT-RACE').remaining, 0);
    return `8 次并发结果：${race.map(display).join('、')}；remaining = 0`;
  });

  await check('名额用尽后返回 full', () => {
    strict.equal(outcome(raceStore.reserve('ACT-RACE', 'LATE')), 'full');
    return '剩余 0 时 reserve -> full';
  });

  await check('名额必须为正整数', () => {
    strict.throws(() => store.create('ACT-BAD', 0), /名额必须是正整数/);
    strict.throws(() => store.create('ACT-BAD', 1.5), /名额必须是正整数/);
    return 'capacity=0 与 capacity=1.5 均被拒绝';
  });

  await check('未配置名额的活动返回 404', () => {
    strict.throws(() => store.read('ACT-NONE'), error => error.status === 404);
    return 'read(ACT-NONE) -> E_QUOTA_NOT_FOUND (404)';
  });

  if (revision === 2) {
    await check('v2：read 返回 capacity 与 version=2', () => {
      const quota = store.read('ACT-Q1');
      strict.equal(quota.capacity, 3);
      strict.equal(quota.version, 2);
      return JSON.stringify(quota);
    });
    await check('v2：reserve 返回 { result, remaining }', () => {
      strict.equal(typeof first, 'object');
      strict.equal(first.result, 'reserved');
      strict.equal(typeof first.remaining, 'number');
      strict.equal(duplicate.result, 'duplicate');
      return `reserve -> ${JSON.stringify(first)}`;
    });
  }
}

async function checkActivityService({workspace, revision, assert: check}) {
  const {quota, activities} = await buildActivityFixtures(workspace, {id: 'ACT-T2', title: '测试活动', capacity: 2});

  await check('创建活动返回活动编号、开始时间与剩余名额', () => {
    const activity = activities.get('ACT-T2');
    strict.equal(activity.title, '测试活动');
    strict.equal(activity.startAt, '2026-12-30T10:00:00+08:00');
    strict.equal(activity.quota.remaining, 2);
    return `GET 活动详情 -> ${JSON.stringify(activity)}`;
  });

  await check('列表按开始时间升序返回', () => {
    activities.create({id: 'ACT-T0', title: '更早的活动', startAt: '2026-12-01T09:00:00+08:00', capacity: 1, organizerId: 'T1001'});
    const ids = activities.list().map(activity => activity.id);
    strict.deepEqual(ids, ['ACT-T0', 'ACT-T2']);
    return `列表顺序：${ids.join(' → ')}`;
  });

  await check('名额由 quota 实时透传，不在活动实体里复制状态', () => {
    quota.reserve('ACT-T2', '2026009');
    strict.equal(activities.get('ACT-T2').quota.remaining, 1);
    return 'reserve 后 GET 详情 remaining 由 2 变为 1';
  });

  await check('标题、开始时间、名额的非法输入被拒绝', () => {
    strict.throws(() => activities.create({title: '', startAt: '2026-12-30T10:00:00+08:00', capacity: 1, organizerId: 'T1'}), /活动标题不能为空/);
    strict.throws(() => activities.create({title: 'X', startAt: '2026-13-40', capacity: 1, organizerId: 'T1'}), /开始时间/);
    strict.throws(() => activities.create({title: 'X', startAt: '2026-12-30T10:00:00+08:00', capacity: 0, organizerId: 'T1'}), /名额/);
    return '空标题、非法开始时间、0 名额均返回 E_ACTIVITY_*';
  });

  const {handleActivityApi} = await load(workspace, 'modules/activity/routes.mjs');
  const services = {quota, activities};

  await check('GET /api/activities 返回活动与名额契约版本', async () => {
    const result = await handleActivityApi({method: 'GET', pathname: '/api/activities', user: null, body: {}, services});
    strict.equal(result.status, 200);
    strict.equal(result.body.activities.length >= 2, true);
    strict.equal(result.body.quotaVersion, revision);
    return `HTTP 200，${result.body.activities.length} 个活动，quotaVersion=${result.body.quotaVersion}`;
  });

  await check('POST /api/activities 仅组织者可用', async () => {
    const body = {title: '组织者新建活动', startAt: '2026-12-31T18:30:00+08:00', capacity: 4};
    await strict.rejects(
      () => Promise.resolve().then(() => handleActivityApi({method: 'POST', pathname: '/api/activities', user: {id: '2026001', role: 'student'}, body, services})),
      error => error.status === 403,
    );
    const created = await handleActivityApi({method: 'POST', pathname: '/api/activities', user: {id: 'T1001', role: 'organizer'}, body, services});
    strict.equal(created.status, 201);
    strict.equal(created.body.capacity, 4);
    return `学生 -> 403；组织者 -> 201（${created.body.id}）`;
  });

  if (revision === 2) {
    await check('v2：详情与列表带出 capacity 与 version', async () => {
      const detail = activities.get('ACT-T2');
      strict.equal(detail.quota.capacity, 2);
      strict.equal(detail.quota.version, 2);
      return `detail.quota = ${JSON.stringify(detail.quota)}`;
    });
  }
}

async function checkActivityShell({workspace, revision, assert: check}) {
  const {createCampusServer} = await load(workspace, 'server.mjs');
  const app = await createCampusServer({port: 0});
  try {
    await check('首页返回活动页外壳并引用报名脚本占位', async () => {
      const page = await request(app.url, '/');
      strict.equal(page.status, 200);
      strict.match(page.payload, /校园活动报名/);
      strict.match(page.payload, /registration\.js/);
      return 'GET / -> 200，含标题与 registration.js 占位';
    });

    await check('活动列表显示标题、开始时间与剩余名额（AC-01）', async () => {
      const list = await request(app.url, '/api/activities');
      const seeded = list.payload.activities.find(activity => activity.id === 'ACT-1001');
      strict.equal(list.status, 200);
      strict.equal(seeded.title, '周末校园定向越野');
      strict.match(seeded.startAt, /^2026-12-19T09:00:00\+08:00$/);
      strict.equal(seeded.quota.remaining, 12);
      return `GET /api/activities -> 200；ACT-1001 剩余 ${seeded.quota.remaining}（报名模块未交付，种子报名未写入）`;
    });

    await check('活动详情可按编号读取', async () => {
      const detail = await request(app.url, '/api/activities/ACT-1001');
      strict.equal(detail.status, 200);
      strict.equal(detail.payload.id, 'ACT-1001');
      return 'GET /api/activities/ACT-1001 -> 200';
    });

    await check('学生身份不能创建活动，组织者可以', async () => {
      const body = {title: '接口创建的活动', startAt: '2027-01-05T10:00:00+08:00', capacity: 6};
      const denied = await request(app.url, '/api/activities', {method: 'POST', user: {id: '2026001', role: 'student'}, body});
      strict.equal(denied.status, 403);
      const created = await request(app.url, '/api/activities', {method: 'POST', user: {id: 'T1001', role: 'organizer'}, body});
      strict.equal(created.status, 201);
      strict.equal(created.payload.capacity, 6);
      return '学生 POST -> 403；组织者 POST -> 201';
    });

    await check('报名模块未交付时报名接口不挂载', async () => {
      const result = await request(app.url, '/api/activities/ACT-1001/registrations', {
        method: 'POST', user: {id: '2026001', role: 'student'}, body: {studentId: '2026001'},
      });
      strict.equal(result.status, 404);
      return 'D1 单独启动时 POST 报名接口 -> 404（由外壳按模块存在性挂载）';
    });

    if (revision === 2) {
      await check('v2：接口返回 capacity 与 version', async () => {
        const detail = await request(app.url, '/api/activities/ACT-1001');
        strict.equal(detail.payload.quota.capacity, 12);
        strict.equal(detail.payload.quota.version, 2);
        return `detail.quota = ${JSON.stringify(detail.payload.quota)}`;
      });
    }
  } finally {
    await app.close();
  }
}

async function checkRegistrationService({workspace, revision, assert: check}) {
  const {quota, activities, activity} = await buildActivityFixtures(workspace, {id: 'ACT-R', title: '报名自检', capacity: 1});
  const {createRegistrationService} = await load(workspace, 'modules/registration/registration-service.mjs');
  const service = createRegistrationService({quota});

  const first = service.register({activityId: activity.id, studentId: 'S1'});
  await check('首次报名成功并写入学号与时间', () => {
    strict.equal(first.result, 'reserved');
    strict.equal(first.record.studentId, 'S1');
    strict.match(first.record.registeredAt, /^\d{4}-\d{2}-\d{2}T/);
    strict.equal(service.count(activity.id), 1);
    return `reserved；record=${JSON.stringify(first.record)}`;
  });

  const duplicate = service.register({activityId: activity.id, studentId: 'S1'});
  await check('同一学生重复报名不新增记录（AC-03）', () => {
    strict.equal(duplicate.result, 'duplicate');
    strict.equal(duplicate.record, null);
    strict.equal(service.count(activity.id), 1);
    return 'duplicate；记录数保持 1';
  });

  const full = service.register({activityId: activity.id, studentId: 'S2'});
  await check('最后一个名额已被占用后返回 full（AC-04）', () => {
    strict.equal(full.result, 'full');
    strict.equal(full.record, null);
    strict.equal(service.count(activity.id), 1);
    strict.equal(quota.read(activity.id).remaining, 0);
    return 'full；记录数保持 1，remaining = 0';
  });

  await check('不存在的活动不会写入报名', async () => {
    await strict.rejects(() => Promise.resolve().then(() => service.register({activityId: 'ACT-NONE', studentId: 'S9'})),
      error => error.status === 404);
    strict.equal(service.count('ACT-NONE'), 0);
    return 'ACT-NONE -> 404，记录数 0';
  });

  if (revision === 2) {
    await check('v2：消费结构化 result 与 remaining', () => {
      strict.equal(typeof first.result, 'string');
      strict.equal(first.result, 'reserved');
      strict.equal(typeof first.remaining, 'number');
      return `register -> {result: ${first.result}, remaining: ${first.remaining}}`;
    });
  }
}

async function checkRoster({workspace, revision, assert: check}) {
  const {quota, activities, activity} = await buildActivityFixtures(workspace, {id: 'ACT-L', title: '名单自检', capacity: 3});
  const {createRegistrationService} = await load(workspace, 'modules/registration/registration-service.mjs');
  const {createRoster} = await load(workspace, 'modules/registration/roster.mjs');
  const service = createRegistrationService({quota});
  service.register({activityId: activity.id, studentId: '2026001', at: '2026-12-10T01:00:00.000Z'});
  service.register({activityId: activity.id, studentId: '2026002', at: '2026-12-10T02:00:00.000Z'});
  const roster = createRoster({activities, registrations: service});

  await check('组织者可读取按报名时间排序的名单', () => {
    const result = roster.list(activity.id, {id: 'T1001', role: 'organizer'});
    strict.equal(result.count, 2);
    strict.deepEqual(result.rows.map(row => row.studentId), ['2026001', '2026002']);
    return `名单 2 条：${result.rows.map(row => `${row.studentId}@${row.registeredAt}`).join('、')}`;
  });

  await check('CSV 含学号与报名时间表头（AC-05）', () => {
    const csv = roster.csv(activity.id, {id: 'T1001', role: 'organizer'});
    strict.match(csv, /^\uFEFF学号,报名时间\r\n/);
    strict.match(csv, /2026001,2026-12-10T01:00:00.000Z/);
    strict.match(csv, /2026002,2026-12-10T02:00:00.000Z/);
    return csv.split('\r\n').filter(Boolean).join(' | ');
  });

  await check('非本活动组织者读取名单被拒绝（AC-05）', () => {
    strict.throws(() => roster.list(activity.id, {id: '2026001', role: 'student'}), error => error.status === 403);
    strict.throws(() => roster.list(activity.id, {id: 'T2002', role: 'organizer'}), error => error.status === 403);
    strict.throws(() => roster.csv(activity.id, {id: '2026001', role: 'student'}), error => error.status === 403);
    return '学生与另一位组织者均 -> 403';
  });

  await check('不存在的活动不会返回名单', () => {
    strict.throws(() => roster.list('ACT-NONE', {id: 'T1001', role: 'organizer'}), error => error.status === 404);
    return 'ACT-NONE -> 404';
  });

  if (revision === 2) {
    await check('v2：CSV 字段保持不变', () => {
      const csv = roster.csv(activity.id, {id: 'T1001', role: 'organizer'});
      strict.equal(csv.trim().split('\r\n')[0].replace(/^\uFEFF/, ''), '学号,报名时间');
      return '表头仍为 学号,报名时间';
    });
  }
}

async function checkRegistrationPage({workspace, revision, assert: check}) {
  const {createCampusServer} = await load(workspace, 'server.mjs');
  const app = await createCampusServer({port: 0});
  try {
    await check('页面可加载报名脚本', async () => {
      const page = await request(app.url, '/');
      const script = await request(app.url, '/registration.js');
      strict.equal(page.status, 200);
      strict.equal(script.status, 200);
      strict.match(script.payload, /campus-detail/);
      return 'GET /registration.js -> 200，含 campus-detail 挂载点';
    });

    await check('学生报名成功并返回剩余名额', async () => {
      const result = await request(app.url, '/api/activities/ACT-1003/registrations', {
        method: 'POST', user: {id: '2026999', role: 'student'}, body: {studentId: '2026999'},
      });
      strict.equal(result.status, 201);
      strict.equal(result.payload.result, 'reserved');
      strict.equal(result.payload.activity.quota.remaining, 29);
      return `POST 报名 -> 201；remaining = ${result.payload.activity.quota.remaining}`;
    });

    await check('重复报名返回 duplicate，不新增记录', async () => {
      const result = await request(app.url, '/api/activities/ACT-1003/registrations', {
        method: 'POST', user: {id: '2026999', role: 'student'}, body: {studentId: '2026999'},
      });
      strict.equal(result.status, 200);
      strict.equal(result.payload.result, 'duplicate');
      const roster = await request(app.url, '/api/activities/ACT-1003/registrations', {
        user: {id: 'T2002', role: 'organizer'},
      });
      strict.equal(roster.payload.count, 1);
      return 'duplicate；名单仍为 1 条';
    });

    await check('满员时报 full，不新增记录（AC-04）', async () => {
      const result = await request(app.url, '/api/activities/ACT-1002/registrations', {
        method: 'POST', user: {id: '2026998', role: 'student'}, body: {studentId: '2026998'},
      });
      strict.equal(result.payload.result, 'full');
      const roster = await request(app.url, '/api/activities/ACT-1002/registrations', {
        user: {id: 'T1001', role: 'organizer'},
      });
      strict.equal(roster.payload.count, 2);
      return 'full；名单保持 2 条';
    });

    await check('组织者读取名单、学生读取被拒绝（AC-05）', async () => {
      const denied = await request(app.url, '/api/activities/ACT-1001/registrations', {user: {id: '2026001', role: 'student'}});
      strict.equal(denied.status, 403);
      const allowed = await request(app.url, '/api/activities/ACT-1001/registrations', {user: {id: 'T1001', role: 'organizer'}});
      strict.equal(allowed.status, 200);
      strict.equal(allowed.payload.count, 2);
      return '学生 -> 403；组织者 -> 200（2 条）';
    });

    await check('CSV 导出内容与响应类型正确（AC-05）', async () => {
      const csv = await request(app.url, '/api/activities/ACT-1001/registrations.csv', {user: {id: 'T1001', role: 'organizer'}});
      strict.equal(csv.status, 200);
      strict.match(csv.type, /text\/csv/);
      strict.match(csv.payload, /^(\uFEFF)?学号,报名时间\r\n/);
      strict.match(csv.payload, /2026001,/);
      return `text/csv；${csv.payload.split('\r\n').filter(Boolean).length} 行`;
    });

    await check('两人同时抢最后一个名额最多一人成功（AC-02）', async () => {
      const created = await request(app.url, '/api/activities', {
        method: 'POST', user: {id: 'T1001', role: 'organizer'},
        body: {title: '并发自检活动', startAt: '2027-01-10T10:00:00+08:00', capacity: 1},
      });
      const id = created.payload.id;
      const [left, right] = await Promise.all([
        request(app.url, `/api/activities/${id}/registrations`, {method: 'POST', user: {id: 'S-A', role: 'student'}, body: {}}),
        request(app.url, `/api/activities/${id}/registrations`, {method: 'POST', user: {id: 'S-B', role: 'student'}, body: {}}),
      ]);
      const results = [left.payload.result, right.payload.result].sort();
      strict.deepEqual(results, ['full', 'reserved']);
      const roster = await request(app.url, `/api/activities/${id}/registrations`, {user: {id: 'T1001', role: 'organizer'}});
      strict.equal(roster.payload.count, 1);
      return `并发结果：${results.join('、')}；名单 1 条，remaining = 0`;
    });

    if (revision === 2) {
      await check('v2：报名响应带出 capacity 与 version', async () => {
        const detail = await request(app.url, '/api/activities/ACT-1003');
        strict.equal(detail.payload.quota.capacity, 30);
        strict.equal(detail.payload.quota.version, 2);
        return `ACT-1003 quota = ${JSON.stringify(detail.payload.quota)}`;
      });
    }
  } finally {
    await app.close();
  }
}

const checkers = {
  'D1-T1': checkQuotaStore,
  'D1-T2': checkActivityService,
  'D1-T3': checkActivityShell,
  'D2-T1': checkRegistrationService,
  'D2-T2': checkRoster,
  'D2-T3': checkRegistrationPage,
};

export async function runCheck(taskId, context) {
  const assertions = [];
  const assert = async (name, fn) => {
    try {
      const detail = await fn();
      assertions.push({name, passed: true, detail: typeof detail === 'string' ? detail : ''});
    } catch (error) {
      assertions.push({name, passed: false, detail: error?.message ?? String(error)});
    }
  };
  const checker = checkers[taskId];
  try {
    if (!checker) throw new Error(`缺少 ${taskId} 的自检`);
    await checker({...context, assert});
  } catch (error) {
    assertions.push({name: '自检脚本执行', passed: false, detail: error?.message ?? String(error)});
  }
  const failed = assertions.filter(assertion => !assertion.passed);
  return {
    passed: assertions.length > 0 && failed.length === 0,
    total: assertions.length,
    passedCount: assertions.length - failed.length,
    assertions,
  };
}
