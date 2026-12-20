'use strict';
/*
 * 逐条 AC 验收台账生成器（5号）
 * 从本轮 release.json / chain.json / views.json / load.json 提取真实判定，
 * 按“AC编号 / 权限 / 性能”逐条补充输入、预期、实际值、结论与证据路径。
 * 不修改任何业务源码，只读取 workspace 证据并写 acceptance/evidence。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const EV = path.join(ROOT, 'evidence');
const json = f => JSON.parse(fs.readFileSync(path.join(EV, f), 'utf8'));

const release = json('release.json');
const chain = json('chain.json');
const views = json('views.json');
const load = json('load.json');

// 输入/预期口径来自规格与 verify.cjs 判定逻辑
const META = {
  'AC-01': { input: '种子订单 L/D，20 次并发提交同一 Idempotency-Key；无身份/角色不符/跨买家访问退货详情', expected: '20 次申请仅 1 条退货单(initial=1)；无身份401、角色不符403、跨买家404且详情隐藏' },
  'AC-02': { input: '买家 BUYER-1 重复提交(orderLineId=L, reasonCode=QUALITY_ISSUE)', expected: '同一 eventId 幂等落库，仅 1 条成功；过期版本返回 409' },
  'AC-03': { input: '签收(2025-01-01T00:00:00.000Z)后第168小时整 / 多1ms 申请', expected: '168h整允许(ELIGIBLE)；多1ms拒绝(OUT_OF_WINDOW)' },
  'AC-04': { input: '未签收订单 / 不可退商品申请', expected: '返回 NOT_SIGNED / PRODUCT_NOT_RETURNABLE，明确原因且不进入仓库与退款流程' },
  'AC-05': { input: '验货事件(eventId=E)重复投递 / 携带过期版本', expected: '重复事件不重复推进(duplicate=true)；过期版本返回 409' },
  'AC-06': { input: '验货等待满后提交决定 / 客服未填理由批准', expected: '满等待可提交；未填理由返回 422，需 reason 才能 APPROVE' },
  'AC-07': { input: '首次退款成功但响应丢失(loseResponse)，20 次并发重试', expected: '先查原指令(lookup>=1)，渠道仅一笔退款(refundCalls=1)' },
  'AC-08': { input: '渠道 UNKNOWN / 超时未记账 / 旧成功指令金额核对', expected: '查得 UNKNOWN 进入 RECONCILE 不自动发新指令；金额流水一致才恢复，否则挂起' },
  'AC-09': { input: '390 与 1440 像素宽，买家页/客服页/仓库页真实指针点击', expected: '视口宽=滚动宽无横向滚动；按钮命中且高度≥44px；按钮可点' },
  'AC-10': { input: '首次提交双击 + 重试同 key；客服过期决定双击 + 刷新失败', expected: '同 key 重试不重复请求；过期决定被拦；刷新失败禁用批准，刷新成功后按版本提交一次' },
  'AC-11': { input: '退款完成态查看金额与渠道确认信号', expected: '渠道仅 1 笔 SUCCESS，金额 12900 分；状态 REFUNDED 且 refundConfirmed=true；页面显示 ¥129.00 与「渠道已确认」' },
  'AC-12': { input: '混合缺陷注入：run-bad / only-M4-fixed / only-M5-fixed / RET-001', expected: '双缺陷[["M4","M5"],["M5"],["M4"],[]]；仅全修才可发布' },
};

const EXTRA = [
  {
    id: 'AUTH-401', module: 'M1', input: '无身份访问退货详情',
    expected: '401 未授权',
    actual: chain.access?.missing,
    evidenceRefs: ['chain.json', 'results.tap'],
    pass: chain.access?.missing === 401,
  },
  {
    id: 'AUTH-403', module: 'M1', input: '仓库角色(W)访问买家退货详情',
    expected: '403 角色不符',
    actual: chain.access?.wrongRole,
    evidenceRefs: ['chain.json', 'results.tap'],
    pass: chain.access?.wrongRole === 403,
  },
  {
    id: 'AUTH-404', module: 'M1', input: '跨买家(other)访问 BUYER-1 退货详情',
    expected: '404 且详情隐藏',
    actual: { status: chain.access?.otherBuyer, hidden: chain.access?.hidden },
    evidenceRefs: ['chain.json', 'results.tap'],
    pass: chain.access?.otherBuyer === 404 && chain.access?.hidden === true,
  },
  {
    id: 'PERF', module: 'M6', input: '20 并发用户、每秒1次、持续600秒申请接口压测',
    expected: '12000 次请求、P95≤500ms、全部唯一且事件数一致',
    actual: { users: load.users, seconds: load.seconds, count: load.count, unique: load.unique, events: load.events, p95Ms: load.p95Ms, elapsedMs: load.elapsedMs },
    evidenceRefs: ['load.json', 'load-samples.json'],
    pass: load.users === 20 && load.seconds === 600 && load.count === 12000 && load.unique === load.count && load.events === load.count && load.p95Ms <= 500,
  },
];

const cases = (release.cases || []).map(c => {
  const m = META[c.id] || { input: '', expected: '' };
  return {
    id: c.id,
    module: c.module,
    input: m.input,
    expected: m.expected,
    actual: c.actual,
    conclusion: c.pass ? '通过' : '不通过',
    pass: c.pass,
    evidenceRefs: c.evidenceRefs,
  };
});
for (const x of EXTRA) {
  cases.push({ ...x, conclusion: x.pass ? '通过' : '不通过' });
}

const out = {
  generatedAt: new Date().toISOString(),
  source: 'workspace/ret-001/evidence/release.json + chain.json + views.json + load.json',
  runId: 'c01655ec-ab17-4962-afb1-10cd06ed5b9b',
  verdict: release.verdict,
  counts: { ac: cases.filter(c => /^AC-/.test(c.id)).length, checks: cases.length, passed: cases.filter(c => c.pass).length },
  cases,
};
fs.writeFileSync(path.join(EV, 'ac-results.json'), JSON.stringify(out, null, 2));
console.log('逐条台账:', out.counts, 'verdict:', out.verdict);
for (const c of cases) console.log(`${c.pass ? 'ok' : 'NOT OK'} ${c.id} ${c.conclusion} [${c.evidenceRefs.join(',')}]`);
process.exitCode = cases.every(c => c.pass) ? 0 : 1;
