'use strict';

/*
 * 策略版本表（6 号部署层新增，用于 CR-01 运行期热切换 / 回退）
 *
 * - v1.0.0：基线，签收后 168 小时内允许申请（含 168 小时整，多 1ms 拒绝），资格策略 RET-ELIG-1.0.0
 * - v1.1.0：CR-01 批准变更，仅新申请延长至 240 小时，资格策略 RET-ELIG-1.1.0
 *
 * 约束：退货单在受理时冻结当时生效的 policyVersion（见 returnApplicationService.createReturn），
 * 资格判定按退货单冻结的 policyVersion 取时限（见 eligibilityCheckConsumer.evaluateReturn），
 * 因此旧单在切换 / 回退后仍按原规则继续处理。
 */

const HOUR_MS = 60 * 60 * 1000;

const POLICY_VERSIONS = Object.freeze({
  '1.0.0': Object.freeze({
    policyVersion: '1.0.0',
    specVersion: 'v1.0',
    eligibilityPolicyVersion: 'RET-ELIG-1.0.0',
    returnWindowHours: 168,
    returnWindowMs: 168 * HOUR_MS,
    label: 'v1.0 基线（新申请退货期限 168 小时）',
  }),
  '1.1.0': Object.freeze({
    policyVersion: '1.1.0',
    specVersion: 'v1.1',
    eligibilityPolicyVersion: 'RET-ELIG-1.1.0',
    returnWindowHours: 240,
    returnWindowMs: 240 * HOUR_MS,
    label: 'v1.1 CR-01（仅新申请退货期限 240 小时）',
    approvalRef: 'CR-01 / CR2',
  }),
});

const DEFAULT_POLICY_VERSION = '1.0.0';
const ALL_POLICY_VERSIONS = Object.freeze(Object.keys(POLICY_VERSIONS));

function isKnownPolicyVersion(version) {
  return typeof version === 'string' && Object.prototype.hasOwnProperty.call(POLICY_VERSIONS, version);
}

function resolvePolicyVersion(version) {
  const key = version === undefined || version === null || version === '' ? DEFAULT_POLICY_VERSION : String(version);
  const policy = POLICY_VERSIONS[key];
  if (!policy) {
    const err = new TypeError(`未知策略版本: ${key}`);
    err.code = 'UNKNOWN_POLICY_VERSION';
    throw err;
  }
  return policy;
}

function listPolicies() {
  return ALL_POLICY_VERSIONS.map((v) => ({ ...POLICY_VERSIONS[v] }));
}

module.exports = {
  POLICY_VERSIONS,
  DEFAULT_POLICY_VERSION,
  ALL_POLICY_VERSIONS,
  isKnownPolicyVersion,
  resolvePolicyVersion,
  listPolicies,
};
