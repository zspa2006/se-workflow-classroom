// 报名管理 · 报名登记（quota.v1 时期：reserveSeat 返回字符串）
export function createRegistrationService({quota}) {
  const byActivity = new Map();
  let sequence = 0;

  function recordsOf(activityId) {
    return byActivity.get(activityId) ?? [];
  }

  return {
    register({activityId, studentId, at}) {
      const result = quota.reserve(activityId, studentId);
      if (result !== 'reserved') return {result, remaining: quota.read(activityId).remaining, record: null};

      sequence += 1;
      const record = {
        id: `REG-${String(sequence).padStart(4, '0')}`,
        activityId,
        studentId,
        registeredAt: at ?? new Date().toISOString(),
      };
      if (!byActivity.has(activityId)) byActivity.set(activityId, []);
      recordsOf(activityId).push(record);
      return {result: 'reserved', remaining: quota.read(activityId).remaining, record};
    },
    list(activityId) {
      return [...recordsOf(activityId)].sort((left, right) => left.registeredAt.localeCompare(right.registeredAt));
    },
    count(activityId) {
      return recordsOf(activityId).length;
    },
  };
}
