// 报名管理 · 名单、CSV 与组织者鉴权
function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  throw error;
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function createRoster({activities, registrations}) {
  function authorize(activityId, user) {
    const activity = activities.get(activityId);
    if (!user || user.role !== 'organizer' || user.id !== activity.organizerId) {
      httpError(403, '仅本活动组织者可以查看或导出名单', 'E_ROSTER_FORBIDDEN');
    }
    return activity;
  }

  return {
    list(activityId, user) {
      const activity = authorize(activityId, user);
      const rows = registrations.list(activity.id);
      return {activityId: activity.id, count: rows.length, rows};
    },
    csv(activityId, user) {
      const activity = authorize(activityId, user);
      const lines = ['学号,报名时间'];
      for (const row of registrations.list(activity.id)) {
        lines.push(`${csvCell(row.studentId)},${csvCell(row.registeredAt)}`);
      }
      // 带 BOM，便于用 Excel 直接打开中文表头。
      return '\uFEFF' + lines.join('\r\n') + '\r\n';
    },
  };
}
