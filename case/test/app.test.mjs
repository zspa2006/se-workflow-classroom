import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCampusServer} from '../app/server.mjs';

function identity(user) {
  return user ? {'x-user-id': user.id, 'x-user-role': user.role} : {};
}

async function call(app, path, {method = 'GET', user, body} = {}) {
  const response = await fetch(app.url + path, {
    method,
    headers: {...identity(user), ...(body === undefined ? {} : {'content-type': 'application/json'})},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get('content-type') ?? '';
  return {status: response.status, type, payload: type.includes('json') ? await response.json() : await response.text()};
}

test('活动列表返回 quota.v2 名额与种子数据', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const result = await call(app, '/api/activities');
  assert.equal(result.status, 200);
  assert.equal(result.payload.quotaVersion, 2);
  const seeded = result.payload.activities.find(activity => activity.id === 'ACT-1001');
  assert.equal(seeded.title, '周末校园定向越野');
  assert.deepEqual(seeded.quota, {remaining: 10, capacity: 12, version: 2});
  assert.equal(result.payload.activities.find(activity => activity.id === 'ACT-1002').quota.remaining, 0);
});

test('学生报名、重复报名与满员不写记录', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const first = await call(app, '/api/activities/ACT-1003/registrations', {
    method: 'POST', user: {id: '2026500', role: 'student'}, body: {studentId: '2026500'},
  });
  assert.equal(first.status, 201);
  assert.equal(first.payload.result, 'reserved');
  assert.equal(first.payload.activity.quota.remaining, 29);

  const duplicate = await call(app, '/api/activities/ACT-1003/registrations', {
    method: 'POST', user: {id: '2026500', role: 'student'}, body: {studentId: '2026500'},
  });
  assert.equal(duplicate.payload.result, 'duplicate');

  const full = await call(app, '/api/activities/ACT-1002/registrations', {
    method: 'POST', user: {id: '2026501', role: 'student'}, body: {},
  });
  assert.equal(full.payload.result, 'full');
  assert.equal(full.payload.record, null);

  const roster = await call(app, '/api/activities/ACT-1003/registrations', {user: {id: 'T2002', role: 'organizer'}});
  assert.equal(roster.payload.count, 1);
});

test('组织者鉴权：学生与另一位组织者被拒绝，本活动组织者可导出 CSV', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const deniedStudent = await call(app, '/api/activities/ACT-1001/registrations', {user: {id: '2026001', role: 'student'}});
  assert.equal(deniedStudent.status, 403);
  const deniedOtherOrganizer = await call(app, '/api/activities/ACT-1001/registrations', {user: {id: 'T2002', role: 'organizer'}});
  assert.equal(deniedOtherOrganizer.status, 403);

  const roster = await call(app, '/api/activities/ACT-1001/registrations', {user: {id: 'T1001', role: 'organizer'}});
  assert.equal(roster.status, 200);
  assert.equal(roster.payload.count, 2);
  const csv = await call(app, '/api/activities/ACT-1001/registrations.csv', {user: {id: 'T1001', role: 'organizer'}});
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.payload, /^(?:\uFEFF)?学号,报名时间\r\n/);
  assert.match(csv.payload, /2026001,/);
});

test('创建活动仅组织者可用，并出现在列表与详情中', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const body = {title: '测试创建活动', startAt: '2027-02-01T10:00:00+08:00', capacity: 8};
  const denied = await call(app, '/api/activities', {method: 'POST', user: {id: '2026001', role: 'student'}, body});
  assert.equal(denied.status, 403);
  const created = await call(app, '/api/activities', {method: 'POST', user: {id: 'T1001', role: 'organizer'}, body});
  assert.equal(created.status, 201);
  const detail = await call(app, `/api/activities/${created.payload.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.title, '测试创建活动');
  assert.equal(detail.payload.quota.remaining, 8);
});

test('两人同时抢最后一个名额最多一人成功', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const created = await call(app, '/api/activities', {
    method: 'POST', user: {id: 'T1001', role: 'organizer'},
    body: {title: '并发验收活动', startAt: '2027-03-01T10:00:00+08:00', capacity: 1},
  });
  const id = created.payload.id;
  const [left, right] = await Promise.all([
    call(app, `/api/activities/${id}/registrations`, {method: 'POST', user: {id: 'S-A', role: 'student'}, body: {}}),
    call(app, `/api/activities/${id}/registrations`, {method: 'POST', user: {id: 'S-B', role: 'student'}, body: {}}),
  ]);
  assert.deepEqual([left.payload.result, right.payload.result].sort(), ['full', 'reserved']);
  const roster = await call(app, `/api/activities/${id}/registrations`, {user: {id: 'T1001', role: 'organizer'}});
  assert.equal(roster.payload.count, 1);
});

test('页面与报名脚本可加载', async t => {
  const app = await createCampusServer({port: 0});
  t.after(() => app.close());
  const page = await call(app, '/');
  assert.equal(page.status, 200);
  assert.match(page.payload, /校园活动报名/);
  assert.match(page.payload, /registration\.js/);
  const script = await call(app, '/registration.js');
  assert.equal(script.status, 200);
  assert.match(script.payload, /campus-detail/);
});
