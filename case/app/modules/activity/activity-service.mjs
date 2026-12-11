// 活动管理 · 活动配置与查询
// 负责活动实体、校验、列表与详情。名额读写全部委托给 quota store。
const START_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export class ActivityError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'ActivityError';
    this.code = code;
    this.status = status;
  }
}

function text(value, label, max = 80) {
  if (typeof value !== 'string' || !value.trim()) throw new ActivityError('E_ACTIVITY_INPUT', `${label}不能为空`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ActivityError('E_ACTIVITY_INPUT', `${label}不能超过 ${max} 个字符`);
  return trimmed;
}

function startAt(value) {
  if (typeof value !== 'string' || !START_AT.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ActivityError('E_ACTIVITY_START', '开始时间需为带时区的 ISO 8601 时间');
  }
  return value;
}

function capacity(value) {
  if (!Number.isInteger(value) || value < 1 || value > 500) {
    throw new ActivityError('E_ACTIVITY_CAPACITY', '名额需为 1 至 500 的整数');
  }
  return value;
}

export function createActivityService({quota}) {
  const rows = new Map();
  let sequence = 1000;

  function nextId() {
    let candidate;
    do {
      sequence += 1;
      candidate = `ACT-${sequence}`;
    } while (rows.has(candidate));
    return candidate;
  }

  function idOf(value) {
    if (value === undefined || value === null || value === '') return nextId();
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(value.trim())) {
      throw new ActivityError('E_ACTIVITY_ID', '活动编号需为 3 至 32 位字母、数字、下划线或短横线');
    }
    return value.trim();
  }

  return {
    create(input = {}) {
      const id = idOf(input.id);
      if (rows.has(id)) throw new ActivityError('E_ACTIVITY_EXISTS', `活动编号 ${id} 已存在`, 409);
      const record = {
        id,
        title: text(input.title, '活动标题', 40),
        startAt: startAt(input.startAt),
        capacity: capacity(input.capacity),
        organizerId: text(input.organizerId, '组织者身份', 32),
      };
      quota.create(id, record.capacity);
      rows.set(id, record);
      return this.get(id);
    },
    get(id) {
      const key = text(id, '活动编号', 32);
      const row = rows.get(key);
      if (!row) throw new ActivityError('E_ACTIVITY_NOT_FOUND', `活动 ${key} 不存在`, 404);
      return {...row, quota: quota.read(row.id)};
    },
    list() {
      return [...rows.values()]
        .sort((left, right) => left.startAt.localeCompare(right.startAt))
        .map(row => ({...row, quota: quota.read(row.id)}));
    },
    has(id) {
      return rows.has(String(id ?? '').trim());
    },
    isOrganizer(id, user) {
      const row = rows.get(String(id ?? '').trim());
      return Boolean(row && user?.role === 'organizer' && user.id === row.organizerId);
    },
  };
}
