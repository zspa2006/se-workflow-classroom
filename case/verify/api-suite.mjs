import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function closeServerSafe(app) {
  if (!app) return;
  try {
    app.server?.closeAllConnections?.();
  } catch { /* ignore */ }
  await app.close().catch(() => {});
}

async function withFreshServer(createCampusServer, fn) {
  const app = await createCampusServer({ port: 0 });
  try {
    return await fn(app);
  } finally {
    await closeServerSafe(app);
  }
}

function createApiClient(baseUrl, logEntries) {
  return async function call(path, { method = 'GET', user = null, body, scenario = '' } = {}) {
    const headers = {
      ...(user ? { 'x-user-id': user.id, 'x-user-role': user.role } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const startedAt = new Date().toISOString();
    const response = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') ?? '';
    const text = rawBuffer.toString('utf8');
    let payload = text;
    if (contentType.includes('application/json')) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    const record = {
      scenario,
      startedAt,
      method,
      path,
      user,
      requestBody: body ?? null,
      status: response.status,
      contentType,
      contentDisposition: response.headers.get('content-disposition') ?? null,
      bytes: rawBuffer.length,
      bomHex: rawBuffer.subarray(0, 3).toString('hex'),
      payload,
    };
    logEntries.push(record);
    return { ...record, rawBuffer, text };
  };
}

function parseCsvLines(utf8WithoutBom) {
  const lines = utf8WithoutBom.replace(/\r\n/g, '\n').split('\n').filter(line => line.length > 0);
  return lines.map(line => line.split(','));
}

async function runDisplayApi(createCampusServer, logEntries) {
  return withFreshServer(createCampusServer, async app => {
    const call = createApiClient(app.url, logEntries);
    const list = await call('/api/activities', { scenario: 'TC-DISPLAY' });
    const detail = await call('/api/activities/ACT-1001', { scenario: 'TC-DISPLAY' });

    const seeded = list.payload?.activities?.find(a => a.id === 'ACT-1001');
    const v2Checks = [
      {
        name: 'GET /api/activities 返回 quotaVersion = 2',
        passed: list.status === 200 && list.payload?.quotaVersion === 2,
        actual: `status=${list.status}, quotaVersion=${list.payload?.quotaVersion}`,
      },
      {
        name: 'ACT-1001 quota 包含 { remaining, capacity, version: 2 }',
        passed: Boolean(
          detail.status === 200 &&
          detail.payload?.quota &&
          Number.isInteger(detail.payload.quota.remaining) &&
          Number.isInteger(detail.payload.quota.capacity) &&
          detail.payload.quota.version === 2,
        ),
        actual: JSON.stringify(detail.payload?.quota ?? null),
      },
    ];

    const dataOk = Boolean(
      list.status === 200 &&
      detail.status === 200 &&
      seeded &&
      detail.payload?.id === 'ACT-1001' &&
      detail.payload?.title === '周末校园定向越野' &&
      detail.payload?.startAt === '2026-12-19T09:00:00+08:00' &&
      detail.payload?.capacity === 12 &&
      detail.payload?.quota?.remaining === 10 &&
      seeded.title === detail.payload.title &&
      seeded.quota?.remaining === detail.payload.quota.remaining,
    );
    const v2Ok = v2Checks.every(c => c.passed);
    const passed = dataOk && v2Ok;

    return {
      passed,
      operation: 'GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段',
      expected: 'HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2',
      actual: detail.status === 200
        ? `API 返回 ${detail.payload?.title}（${detail.payload?.startAt}），剩余 ${detail.payload?.quota?.remaining}/${detail.payload?.capacity}，quotaVersion=${list.payload?.quotaVersion}`
        : `HTTP ${detail.status}`,
      symptom: passed ? null : 'API 活动列表/详情字段或 quota.v2 结构异常',
      fault: passed ? null : { task: 'D1-T2', file: 'modules/activity/activity-service.mjs', symbol: 'get()' },
      rootCause: passed ? null : '活动列表或详情接口返回字段与预期不一致',
      activity: detail.payload,
      v2Checks,
    };
  });
}

async function runLastSeatApi(createCampusServer, logEntries) {
  return withFreshServer(createCampusServer, async app => {
    const call = createApiClient(app.url, logEntries);
    const created = await call('/api/activities', {
      scenario: 'TC-LAST-SEAT',
      method: 'POST',
      user: { id: 'T1001', role: 'organizer' },
      body: { title: '并发抢占最后一个名额', startAt: '2027-03-01T10:00:00+08:00', capacity: 1 },
    });
    const activityId = created.payload?.id;
    const [resA, resB] = await Promise.all([
      call(`/api/activities/${activityId}/registrations`, {
        scenario: 'TC-LAST-SEAT',
        method: 'POST',
        user: { id: 'S-RACE-1', role: 'student' },
        body: { studentId: 'S-RACE-1' },
      }),
      call(`/api/activities/${activityId}/registrations`, {
        scenario: 'TC-LAST-SEAT',
        method: 'POST',
        user: { id: 'S-RACE-2', role: 'student' },
        body: { studentId: 'S-RACE-2' },
      }),
    ]);

    const afterDetail = await call(`/api/activities/${activityId}`, { scenario: 'TC-LAST-SEAT' });
    const afterRoster = await call(`/api/activities/${activityId}/registrations`, {
      scenario: 'TC-LAST-SEAT',
      user: { id: 'T1001', role: 'organizer' },
    });

    const responses = [resA, resB];
    const reservedResponses = responses.filter(r => r.status === 201 && r.payload?.result === 'reserved');
    const fullResponses = responses.filter(r => r.status === 200 && r.payload?.result === 'full');
    const winnerId = reservedResponses[0]?.user?.id ?? null;
    const remaining = afterDetail.payload?.quota?.remaining;
    const rosterCount = afterRoster.payload?.count;
    const rosterStudentIds = (afterRoster.payload?.rows ?? []).map(r => r.studentId);

    const passed = Boolean(
      created.status === 201 &&
      reservedResponses.length === 1 &&
      fullResponses.length === 1 &&
      remaining === 0 &&
      rosterCount === 1 &&
      rosterStudentIds.length === 1 &&
      rosterStudentIds[0] === winnerId,
    );

    const signature = {
      reservedCount: reservedResponses.length,
      fullCount: fullResponses.length,
      statuses: [resA.status, resB.status],
      results: [resA.payload?.result, resB.payload?.result],
      remaining,
      rosterCount,
      rosterStudentIds,
    };

    return {
      passed,
      operation: `组织者创建容量 1 的活动 ${activityId}，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名`,
      expected: '恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者',
      actual: `并发响应 [${resA.status}/${resA.payload?.result}, ${resB.status}/${resB.payload?.result}]，最终 remaining=${remaining}，名单 ${rosterCount} 条 (${rosterStudentIds.join(', ')})`,
      symptom: passed
        ? null
        : `容量 1 活动并发抢座出现 ${reservedResponses.length} 次 reserved，remaining=${remaining}，名单增至 ${rosterCount} 条`,
      fault: passed
        ? null
        : { task: 'D1-T1', file: 'modules/activity/quota-store.mjs', symbol: 'reserve()' },
      rootCause: passed
        ? null
        : 'quota-store.mjs reserve() 容量满额边界判断失效（容量 1 被两名并发请求同时占用导致超卖）',
      signature,
      details: {
        activityId,
        responses: responses.map(r => ({ studentId: r.user.id, status: r.status, result: r.payload?.result, remaining: r.payload?.remaining })),
        afterDetail: afterDetail.payload,
        afterRoster: afterRoster.payload,
      },
    };
  });
}

async function runDuplicateApi(createCampusServer, logEntries) {
  return withFreshServer(createCampusServer, async app => {
    const call = createApiClient(app.url, logEntries);
    const created = await call('/api/activities', {
      scenario: 'TC-DUPLICATE',
      method: 'POST',
      user: { id: 'T1001', role: 'organizer' },
      body: { title: '重复报名 API 验证活动', startAt: '2027-03-02T14:00:00+08:00', capacity: 3 },
    });
    const activityId = created.payload?.id;
    const student = { id: '2026801', role: 'student' };

    const first = await call(`/api/activities/${activityId}/registrations`, {
      scenario: 'TC-DUPLICATE',
      method: 'POST',
      user: student,
      body: { studentId: student.id },
    });
    const rosterBefore = await call(`/api/activities/${activityId}/registrations`, {
      scenario: 'TC-DUPLICATE',
      user: { id: 'T1001', role: 'organizer' },
    });
    const second = await call(`/api/activities/${activityId}/registrations`, {
      scenario: 'TC-DUPLICATE',
      method: 'POST',
      user: student,
      body: { studentId: student.id },
    });
    const detailAfter = await call(`/api/activities/${activityId}`, { scenario: 'TC-DUPLICATE' });
    const rosterAfter = await call(`/api/activities/${activityId}/registrations`, {
      scenario: 'TC-DUPLICATE',
      user: { id: 'T1001', role: 'organizer' },
    });

    const passed = Boolean(
      created.status === 201 &&
      first.status === 201 &&
      first.payload?.result === 'reserved' &&
      first.payload?.activity?.quota?.remaining === 2 &&
      second.status === 200 &&
      second.payload?.result === 'duplicate' &&
      second.payload?.record === null &&
      detailAfter.payload?.quota?.remaining === 2 &&
      rosterBefore.payload?.count === 1 &&
      rosterAfter.payload?.count === 1 &&
      JSON.stringify(rosterBefore.payload?.rows) === JSON.stringify(rosterAfter.payload?.rows),
    );

    return {
      passed,
      operation: `在容量 3 新活动 ${activityId} 中，同一学生 ${student.id} 连续两次 POST 报名`,
      expected: '首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同',
      actual: `首次 ${first.status}/${first.payload?.result}，第二次 ${second.status}/${second.payload?.result}，remaining=${detailAfter.payload?.quota?.remaining}，名单前后=${rosterBefore.payload?.count}->${rosterAfter.payload?.count}`,
      symptom: passed ? null : '重复报名判定或幂等保留名额异常',
      fault: passed ? null : { task: 'D2-T1', file: 'modules/registration/registration-service.mjs', symbol: 'register()' },
      rootCause: passed ? null : '重复报名未返回 duplicate 或错误修改了名额/名单',
      details: { activityId, first: first.payload, second: second.payload, rosterBefore: rosterBefore.payload, rosterAfter: rosterAfter.payload },
    };
  });
}

async function runFullApi(createCampusServer, logEntries) {
  return withFreshServer(createCampusServer, async app => {
    const call = createApiClient(app.url, logEntries);
    const beforeDetail = await call('/api/activities/ACT-1002', { scenario: 'TC-FULL' });
    const beforeRoster = await call('/api/activities/ACT-1002/registrations', {
      scenario: 'TC-FULL',
      user: { id: 'T1001', role: 'organizer' },
    });
    const preconditionOk = Boolean(
      beforeDetail.status === 200 &&
      beforeDetail.payload?.quota?.remaining === 0 &&
      beforeRoster.status === 200 &&
      beforeRoster.payload?.count === 2,
    );

    const lateStudent = { id: '2026888', role: 'student' };
    const attempt = await call('/api/activities/ACT-1002/registrations', {
      scenario: 'TC-FULL',
      method: 'POST',
      user: lateStudent,
      body: { studentId: lateStudent.id },
    });
    const afterDetail = await call('/api/activities/ACT-1002', { scenario: 'TC-FULL' });
    const afterRoster = await call('/api/activities/ACT-1002/registrations', {
      scenario: 'TC-FULL',
      user: { id: 'T1001', role: 'organizer' },
    });

    const remaining = afterDetail.payload?.quota?.remaining;
    const rosterCount = afterRoster.payload?.count;
    const rosterStudentIds = (afterRoster.payload?.rows ?? []).map(r => r.studentId);
    const passed = Boolean(
      preconditionOk &&
      attempt.status === 200 &&
      attempt.payload?.result === 'full' &&
      attempt.payload?.record === null &&
      remaining === 0 &&
      rosterCount === 2 &&
      !rosterStudentIds.includes(lateStudent.id),
    );

    const signature = {
      status: attempt.status,
      result: attempt.payload?.result ?? null,
      remaining,
      rosterCount,
      rosterStudentIds,
    };

    return {
      passed,
      operation: `新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 ${lateStudent.id} 发出首个越界 POST 报名`,
      expected: '返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变',
      actual: `前置名单=${beforeRoster.payload?.count}/remaining=${beforeDetail.payload?.quota?.remaining}；越界请求响应 ${attempt.status}/${attempt.payload?.result}，随后 remaining=${remaining}，名单 ${rosterCount} 条`,
      symptom: passed
        ? null
        : `已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP ${attempt.status}/${attempt.payload?.result}，remaining=${remaining}，名单增至 ${rosterCount} 条`,
      fault: passed
        ? null
        : { task: 'D1-T1', file: 'modules/activity/quota-store.mjs', symbol: 'reserve()' },
      rootCause: passed
        ? null
        : 'quota-store.mjs reserve() 满员条件未拦截 reserved.size === capacity 的越界请求',
      signature,
      details: {
        preconditionOk,
        beforeDetail: beforeDetail.payload,
        beforeRoster: beforeRoster.payload,
        attempt: attempt.payload,
        afterDetail: afterDetail.payload,
        afterRoster: afterRoster.payload,
      },
    };
  });
}

async function runExportApi(createCampusServer, logEntries) {
  return withFreshServer(createCampusServer, async app => {
    const call = createApiClient(app.url, logEntries);
    const unauthorizedSpecs = [
      { label: '学生读取名单', path: '/api/activities/ACT-1001/registrations', user: { id: '2026001', role: 'student' } },
      { label: '学生导出 CSV', path: '/api/activities/ACT-1001/registrations.csv', user: { id: '2026001', role: 'student' } },
      { label: '非本活动组织者 T2002 读取名单', path: '/api/activities/ACT-1001/registrations', user: { id: 'T2002', role: 'organizer' } },
      { label: '非本活动组织者 T2002 导出 CSV', path: '/api/activities/ACT-1001/registrations.csv', user: { id: 'T2002', role: 'organizer' } },
    ];
    const unauthorizedResults = [];
    for (const item of unauthorizedSpecs) {
      const res = await call(item.path, { scenario: 'TC-EXPORT', user: item.user });
      unauthorizedResults.push({ label: item.label, status: res.status, code: res.payload?.error?.code ?? null });
    }

    const ownerRoster = await call('/api/activities/ACT-1001/registrations', {
      scenario: 'TC-EXPORT',
      user: { id: 'T1001', role: 'organizer' },
    });
    const ownerCsv = await call('/api/activities/ACT-1001/registrations.csv', {
      scenario: 'TC-EXPORT',
      user: { id: 'T1001', role: 'organizer' },
    });

    const all403 = unauthorizedResults.every(r => r.status === 403);
    const bomOk = ownerCsv.rawBuffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const decoded = bomOk ? ownerCsv.rawBuffer.subarray(3).toString('utf8') : ownerCsv.text;
    const rows = parseCsvLines(decoded);
    const headerOk = rows[0]?.[0] === '学号' && rows[0]?.[1] === '报名时间';
    const expectedRows = (ownerRoster.payload?.rows ?? []).map(r => [r.studentId, r.registeredAt]);
    const dataMatch =
      rows.length - 1 === expectedRows.length &&
      expectedRows.every((exp, idx) => rows[idx + 1]?.[0] === exp[0] && rows[idx + 1]?.[1] === exp[1]);
    const passed = Boolean(
      all403 &&
      ownerRoster.status === 200 &&
      ownerCsv.status === 200 &&
      ownerCsv.contentType.includes('text/csv') &&
      bomOk &&
      headerOk &&
      dataMatch,
    );

    return {
      passed,
      operation: '校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果',
      expected: '4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录',
      actual: `越权状态=[${unauthorizedResults.map(r => `${r.label}:${r.status}`).join(', ')}]；T1001 名单=${ownerRoster.status}(${ownerRoster.payload?.count}条)，CSV=${ownerCsv.status}(BOM=${bomOk}, 行=${rows.length - 1})`,
      symptom: passed ? null : '名单/CSV 鉴权或 CSV 响应内容不符合 AC-05',
      fault: passed ? null : { task: 'D2-T2', file: 'modules/registration/roster.mjs', symbol: 'authorize()/csv()' },
      rootCause: passed ? null : '组织者鉴权或 CSV 格式校验失败',
      details: { unauthorizedResults, ownerRoster: ownerRoster.payload, csvBytes: ownerCsv.bytes, bomOk, rows },
    };
  });
}

export async function runApiSuite({ createCampusServer, modeDir, modeRelDir } = {}) {
  const logEntries = [];
  const tcDisplay = await runDisplayApi(createCampusServer, logEntries);
  const tcLastSeat = await runLastSeatApi(createCampusServer, logEntries);
  const tcDuplicate = await runDuplicateApi(createCampusServer, logEntries);
  const tcFull = await runFullApi(createCampusServer, logEntries);
  const tcExport = await runExportApi(createCampusServer, logEntries);

  const apiLogRel = modeRelDir ? `${modeRelDir}/api-log.json` : 'api-log.json';
  if (modeDir) {
    await mkdir(modeDir, { recursive: true });
    await writeFile(join(modeDir, 'api-log.json'), JSON.stringify({
      generatedAt: new Date().toISOString(),
      requests: logEntries,
    }, null, 2), 'utf8');
  }

  const unexpected5xx = logEntries.filter(entry => entry.status >= 500);
  const v2Checks = tcDisplay.v2Checks ?? [];

  return {
    apiLogRel,
    unexpected5xx,
    observedContractVersion: 2,
    v2Compatibility: {
      passed: v2Checks.every(c => c.passed),
      checks: v2Checks,
    },
    resultsByTcId: {
      'TC-DISPLAY': tcDisplay,
      'TC-LAST-SEAT': tcLastSeat,
      'TC-DUPLICATE': tcDuplicate,
      'TC-FULL': tcFull,
      'TC-EXPORT': tcExport,
    },
  };
}
