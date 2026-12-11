// 报名管理 · 报名登记（消费活动管理的 quota 接口）
// 只有名额占用返回 reserved 时才写入报名记录；duplicate / full 一律不写。
export function createRegistrationService({quota}) {
  const byActivity = new Map();
  let sequence = 0;

  function recordsOf(activityId) {
    return byActivity.get(activityId) ?? [];
  }

  return {
    register({activityId, studentId, at}) {
      const reservation = quota.reserve(activityId, studentId);
      const {result, remaining} = reservation;
      if (result !== 'reserved') return {result, remaining, record: null};

      sequence += 1;
      const record = {
        id: `REG-${String(sequence).padStart(4, '0')}`,
        activityId,
        studentId,
        registeredAt: at ?? new Date().toISOString(),
      };
      if (!byActivity.has(activityId)) byActivity.set(activityId, []);
      recordsOf(activityId).push(record);
      return {result: 'reserved', remaining, record};
    },
    list(activityId) {
      return [...recordsOf(activityId)].sort((left, right) => left.registeredAt.localeCompare(right.registeredAt));
    },
    count(activityId) {
      return recordsOf(activityId).length;
    },
  };
}
