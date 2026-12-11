// 活动管理的种子数据：启动时由 server.mjs 写入进程内存。
export const seedActivities = [
  {
    id: 'ACT-1001',
    title: '周末校园定向越野',
    startAt: '2026-12-19T09:00:00+08:00',
    capacity: 12,
    organizerId: 'T1001',
  },
  {
    id: 'ACT-1002',
    title: '开源软件工作坊',
    startAt: '2026-12-20T19:00:00+08:00',
    capacity: 2,
    organizerId: 'T1001',
  },
  {
    id: 'ACT-1003',
    title: '毕业季摄影分享',
    startAt: '2026-12-24T14:30:00+08:00',
    capacity: 30,
    organizerId: 'T2002',
  },
];
