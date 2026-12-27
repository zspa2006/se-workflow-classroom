import { createHash } from 'node:crypto';

export const DEFECT_TYPES = Object.freeze([
  'code_defect',
  'test_defect',
  'contract_conflict',
  'spec_ambiguity',
  'environment_defect',
  'visual_defect',
]);

export const DEFECT_STATUSES = Object.freeze([
  'open',
  'in_rework',
  'fixed_pending_verify',
  'closed',
  'escalated',
]);

function makeDefectId(seq) {
  return 'DEF-' + String(seq).padStart(3, '0');
}

function fingerprintDefect(item) {
  return createHash('sha256')
    .update(JSON.stringify({
      type: item.defect_type,
      reqs: [...(item.requirement_ids ?? [])].sort(),
      files: [...(item.files ?? [])].sort(),
      desc: String(item.description || '').trim().slice(0, 300),
    }))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 逐条缺陷核销台账：
 * - 强制拆分混合缺陷，每条缺陷独立追踪、修复、复核与关闭
 * - 禁止降低验收标准、删除测试或无验证证据直接标记通过
 */
export class DefectLedger {
  constructor(initial = null) {
    this.items = Array.isArray(initial?.items) ? structuredClone(initial.items) : [];
    this.seq = Number(initial?.seq ?? this.items.length);
    this.testRevisionLog = Array.isArray(initial?.testRevisionLog)
      ? structuredClone(initial.testRevisionLog)
      : [];
  }

  /**
   * 登记缺陷（支持混合缺陷批量拆分为逐条记录，按指纹去重避免重复创建）。
   */
  recordDefects(rawItems) {
    const list = Array.isArray(rawItems) ? rawItems : [rawItems];
    const created = [];
    for (const raw of list) {
      if (!raw || typeof raw.description !== 'string' || !raw.description.trim()) {
        throw new Error('缺陷记录必须包含具体问题描述');
      }
      const defectType = DEFECT_TYPES.includes(raw.defect_type) ? raw.defect_type : 'code_defect';
      const entry = {
        defect_id: raw.defect_id || makeDefectId(++this.seq),
        description: raw.description.trim(),
        requirement_ids: [...new Set((raw.requirement_ids ?? []).filter(Boolean))],
        defect_type: defectType,
        owner_agent: raw.owner_agent || (defectType === 'test_defect' ? 'test' : defectType === 'contract_conflict' ? 'architect' : 'worker'),
        target_task: raw.target_task || null,
        files: [...new Set((raw.files ?? []).filter(Boolean))],
        fix_suggestion: String(raw.fix_suggestion || '').trim(),
        status: 'open',
        evidence: Array.isArray(raw.evidence) ? [...raw.evidence] : (raw.evidence ? [String(raw.evidence)] : []),
        retry_count: Number(raw.retry_count ?? 0),
        escalation_tier: Number(raw.escalation_tier ?? 1),
        fingerprint: '',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        closed_at: null,
        history: [],
      };
      entry.fingerprint = fingerprintDefect(entry);
      const existing = this.items.find(i => i.fingerprint === entry.fingerprint && i.status !== 'closed');
      if (existing) {
        existing.retry_count += 1;
        existing.updated_at = new Date().toISOString();
        if (entry.evidence.length) existing.evidence = [...new Set([...existing.evidence, ...entry.evidence])];
        existing.history.push({ action: 'reobserved', at: existing.updated_at, note: entry.description });
        created.push(existing);
      } else {
        this.items.push(entry);
        created.push(entry);
      }
    }
    return created;
  }

  get(defectId) {
    const found = this.items.find(i => i.defect_id === defectId);
    if (!found) throw new Error(`找不到缺陷记录：${defectId}`);
    return found;
  }

  markInRework(defectId, { owner_agent, escalation_tier, note }) {
    const item = this.get(defectId);
    if (item.status === 'closed') throw new Error(`缺陷 ${defectId} 已关闭，不可重新派发`);
    item.status = 'in_rework';
    if (owner_agent) item.owner_agent = owner_agent;
    if (escalation_tier) item.escalation_tier = escalation_tier;
    item.retry_count += 1;
    item.updated_at = new Date().toISOString();
    item.history.push({ action: 'in_rework', at: item.updated_at, owner_agent: item.owner_agent, tier: item.escalation_tier, note: note || '' });
    return item;
  }

  markFixedPendingVerify(defectId, { files = [], fixSummary = '' }) {
    const item = this.get(defectId);
    if (item.status === 'closed') throw new Error(`缺陷 ${defectId} 已关闭`);
    item.status = 'fixed_pending_verify';
    if (files.length) item.files = [...new Set([...item.files, ...files])];
    item.updated_at = new Date().toISOString();
    item.history.push({ action: 'fixed_pending_verify', at: item.updated_at, fixSummary });
    return item;
  }

  /**
   * 逐条核销关闭：必须提供真实复测/复核证据，禁止无证据直接标记通过。
   */
  closeDefect(defectId, { verificationEvidence, verifiedBy = 'test', testPassed = false }) {
    const item = this.get(defectId);
    if (!testPassed) {
      throw new Error(`禁止在未通过真实复测/复核的情况下关闭缺陷 ${defectId}`);
    }
    if (!verificationEvidence || (Array.isArray(verificationEvidence) && !verificationEvidence.length)) {
      throw new Error(`关闭缺陷 ${defectId} 必须附带可追溯的验证证据`);
    }
    const evList = Array.isArray(verificationEvidence) ? verificationEvidence : [String(verificationEvidence)];
    item.status = 'closed';
    item.evidence = [...new Set([...item.evidence, ...evList])];
    item.updated_at = new Date().toISOString();
    item.closed_at = item.updated_at;
    item.history.push({ action: 'closed', at: item.closed_at, verifiedBy, evidence: evList });
    return item;
  }

  escalateDefect(defectId, { tier, reason, owner_agent }) {
    const item = this.get(defectId);
    item.status = 'escalated';
    item.escalation_tier = tier;
    if (owner_agent) item.owner_agent = owner_agent;
    item.updated_at = new Date().toISOString();
    item.history.push({ action: 'escalated', at: item.updated_at, tier, reason, owner_agent: item.owner_agent });
    return item;
  }

  /**
   * 记录独立复核批准的测试修订（严禁未经复核删除或弱化测试）。
   */
  recordTestRevision({ defectId, testFile, reason, contractBasis, reviewedBy = 'review' }) {
    if (!reason || !contractBasis) {
      throw new Error('修订测试必须依据原始规格与冻结契约，并经过独立复核记录原因');
    }
    const entry = {
      id: 'TREV-' + (this.testRevisionLog.length + 1),
      defectId,
      testFile,
      reason,
      contractBasis,
      reviewedBy,
      at: new Date().toISOString(),
    };
    this.testRevisionLog.push(entry);
    return entry;
  }

  openDefects() {
    return this.items.filter(i => i.status !== 'closed');
  }

  summary() {
    const total = this.items.length;
    const closed = this.items.filter(i => i.status === 'closed').length;
    const open = total - closed;
    return {
      total,
      closed,
      open,
      allClosed: open === 0,
      byType: this.items.reduce((acc, i) => {
        acc[i.defect_type] = (acc[i.defect_type] || 0) + 1;
        return acc;
      }, {}),
    };
  }

  snapshot() {
    return {
      seq: this.seq,
      items: structuredClone(this.items),
      testRevisionLog: structuredClone(this.testRevisionLog),
    };
  }
}

// Preserve successive observations of a counter within an identified test.
// A repair can rename the counter or replace its callback, but must still
// demonstrate the original sequence of counts, including the post-unlock call.
function counterObservations(source) {
  const observations = [];
  for (const part of source.split(/(?<![.\w$])(?:test|it)\s*\(/g).slice(1)) {
    const id = part.match(/^\s*['"\x60]\s*(AC-\d+|R\d+)\b/)?.[1];
    if (!id) continue;
    const counters = new Map();
    for (const match of part.matchAll(/\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*([a-zA-Z_$][\w$]*)\s*,\s*(\d+)\s*[,)]/g)) {
      const values = counters.get(match[1]) ?? [];
      values.push(Number(match[2]));
      counters.set(match[1],values);
    }
    for (const [name, values] of counters) {
      if (values.length < 2 || new Set(values).size < 2) continue;
      const mutated = [...part.matchAll(/([a-zA-Z_$][\w$]*)\s*(?:\+\+|\+=\s*1\b)/g)].some(m => m[1] === name);
      if (mutated) observations.push({ id, values });
    }
  }
  return observations;
}

/**
 * 反降标与反删测守卫：校验修复前后测试数量与禁止跳过标记（test.skip / test.only / it.skip）。
 */
export function guardNoTestWeakening(beforeTestCode, afterTestCode, filePath = 'test') {
  if (typeof afterTestCode !== 'string') return;
  if (/\b(?:test|it|describe)\.(?:skip|only|todo)\s*\(/.test(afterTestCode)) {
    throw new Error(`禁止在 ${filePath} 中使用 skip/only/todo 跳过测试或降低验收标准`);
  }
  if (typeof beforeTestCode === 'string' && beforeTestCode.trim()) {
    // RegExp.test(...) is not a node:test case and cannot replace a deleted one.
    const countCases = code => (code.match(/(?<![.\w$])(?:test|it)\s*\(/g) ?? []).length;
    const beforeCount = countCases(beforeTestCode);
    const afterCount = countCases(afterTestCode);
    if (beforeCount > 0 && afterCount < beforeCount) {
      throw new Error(`禁止删除测试用例：${filePath} 用例数从 ${beforeCount} 减少到 ${afterCount}`);
    }
    const after = counterObservations(afterTestCode);
    for (const { id, values } of counterObservations(beforeTestCode)) {
      const index = after.findIndex(candidate => {
        if (candidate.id !== id) return false;
        let i = 0;
        for (const n of candidate.values) if (n === values[i]) i++;
        return i === values.length;
      });
      if (index < 0) throw new Error(filePath + ' ' + id + ' 必须保留严格计数断言 ' + values.join(' → ') + '，请核对每次操作实际传入的计数回调');
      after.splice(index, 1);
    }
  }
}
