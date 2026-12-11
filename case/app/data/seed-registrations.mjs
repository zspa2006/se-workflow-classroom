// 报名管理的种子记录：由报名模块加载时写入，时间固定，便于截图和验收复现。
// ACT-1002 容量为 2，两条记录使其启动即满员，用于复现 AC-04。
export const seedRegistrations = [
  {activityId: 'ACT-1001', studentId: '2026001', at: '2026-12-08T01:12:00.000Z'},
  {activityId: 'ACT-1001', studentId: '2026002', at: '2026-12-08T02:04:00.000Z'},
  {activityId: 'ACT-1002', studentId: '2026003', at: '2026-12-09T09:30:00.000Z'},
  {activityId: 'ACT-1002', studentId: '2026004', at: '2026-12-09T09:31:00.000Z'},
];
