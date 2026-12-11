// 活动管理 · 名额存储（quota.v2）
// 只负责「某个活动的名额与已占用学号」，不读取活动标题、时间，也不碰报名记录。
const VERSION = 2;

export class QuotaError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    this.status = status;
  }
}

function normalizeText(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new QuotaError('E_QUOTA_INPUT', `${label}不能为空`, 400);
  }
  return value.trim();
}

function assertCapacity(capacity) {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new QuotaError('E_QUOTA_CAPACITY', '名额必须是正整数', 400);
  }
}

export function createQuotaStore() {
  const rows = new Map();

  function rowOf(activityId) {
    const item = rows.get(activityId);
    if (!item) throw new QuotaError('E_QUOTA_NOT_FOUND', `活动 ${activityId} 尚未配置名额`, 404);
    return item;
  }

  function read(activityId) {
    const row = rowOf(normalizeText(activityId, '活动编号'));
    return {remaining: row.capacity - row.reserved.size, capacity: row.capacity, version: VERSION};
  }

  return {
    version: VERSION,
    read,
    create(activityId, capacity) {
      const id = normalizeText(activityId, '活动编号');
      assertCapacity(capacity);
      if (rows.has(id)) throw new QuotaError('E_QUOTA_EXISTS', `活动 ${id} 已配置过名额`, 409);
      rows.set(id, {capacity, reserved: new Set()});
      return read(id);
    },
    reserve(activityId, studentId) {
      const id = normalizeText(activityId, '活动编号');
      const student = normalizeText(studentId, '学号');
      const row = rowOf(id);
      // 同步临界区：检查与写入之间不让出事件循环，因此最后一个名额只可能被一个学号拿到。
      if (row.reserved.has(student)) return {result: 'duplicate', remaining: row.capacity - row.reserved.size};
      if (row.reserved.size >= row.capacity) return {result: 'full', remaining: 0};
      row.reserved.add(student);
      return {result: 'reserved', remaining: row.capacity - row.reserved.size};
    },
    release(activityId, studentId) {
      const row = rowOf(normalizeText(activityId, '活动编号'));
      row.reserved.delete(normalizeText(studentId, '学号'));
      return read(activityId);
    },
  };
}
