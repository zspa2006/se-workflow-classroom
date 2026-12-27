import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AGENT_ROLES,
  TOPOLOGY_KINDS,
  decideTopology,
  detectWriteScopeConflicts,
  planExecutionWaves,
} from '../lib/orchestration/topology-router.mjs';
import {
  applyContractChange,
  freezeContract,
  parseDesignSpec,
} from '../lib/orchestration/contract-freeze.mjs';
import {
  DefectLedger,
  guardNoTestWeakening,
} from '../lib/orchestration/defect-ledger.mjs';
import {
  FAILURE_KINDS,
  ReworkEngine,
  classifyFailure,
  computeErrorFingerprint,
} from '../lib/orchestration/rework-engine.mjs';
import {
  assembleTaskContext,
  canReuseVerifiedArtifact,
  compressReport,
} from '../lib/orchestration/context-manager.mjs';
import { PersistentBudgetStore } from '../lib/orchestration/budget-store.mjs';
import {
  IsolatedWorkspaceExecutor,
  sanitizedEnv,
} from '../lib/runtime/workspace-executor.mjs';
import { assertCleanForPackaging } from '../lib/orchestration/delivery-agent.mjs';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';

const RET_001_SPEC = `# 电商退货与退款工作流设计规格 v1.0

编号 RET-001，课堂设计样例。只连接模拟支付渠道。

## 2. 数据、状态与一致性

- Return 包含 returnId、orderLineId、buyerId、amountFen、signedAt、submittedAt、status、version、policyVersion。时间均为 UTC，毫秒精度。金额为正整数分；版本从 1 开始，每次状态改变加 1。
- 正常路径为 CHECKING → WAIT_INSPECTION → APPROVED → REFUNDING → REFUNDED。资格拒绝进入 REJECTED。
- 缺少身份返回 401，角色不符返回 403，跨买家访问返回 404，冲突返回 409。

## 3. 模块、接口与验收

### M1 退货申请与订单快照
POST /v1/returns，输入 orderLineId、reasonCode，请求头 Idempotency-Key。
交付前置：无。
- AC-01 同一买家并发提交 20 次相同请求，只产生一张单和一条初始事件。
- AC-02 同键改参数返回 409。访问他人订单返回 404，响应不含订单详情。

### M2 退货资格判定
evaluate(snapshot,submittedAt) 返回 {eligible,reasonCode,policyVersion}。
交付前置：无。仅引用冻结接口：M1，不阻塞开工。
- AC-03 签收后第 168 小时整允许申请，多 1 毫秒则拒绝。
- AC-04 未签收订单或不可退商品返回明确原因，后续不生成退款指令。

### M3 仓库验收与争议处理
POST /v1/returns/{id}/inspection 与 POST /v1/returns/{id}/decision。
交付前置：M1、M2。
- AC-05 重复验货事件不重复推进状态。过期版本返回 409，不覆盖新的决策。
- AC-06 等待验货满 14 天后仍无结果则转人工；客服未填理由时无法批准。

### M4 退款指令与对账
refund(returnId,amountFen) 和 lookup(returnId)。
交付前置：M3。
- AC-07 首次请求已成功但响应丢失时，查询恢复成功结果，渠道只有一笔退款。
- AC-08 连续三次明确的临时未受理后转人工，不出现第四次自动提交。

### M5 进度页与客服工作台
GET /v1/returns/{id}。
交付前置：无。仅引用冻结接口：M1、M3、M4，不阻塞开工。
- AC-09 390 和 1440 像素宽度下操作按钮都可点击，无横向滚动。
- AC-10 退款确认前不显示到账成功；过期决策提示刷新，重复点击不重复提交。

### M6 端到端验证与发布判定
verify(runId) 输出 {verdict,cases,evidenceRefs}。
交付前置：M4、M5。
- AC-11 模拟一笔实付 12900 分的退货，最终只退 12900 分，页面显示 129.00 元。
- AC-12 同时注入退款重复和按钮遮挡，分别归入 M4、M5。仅修一项仍禁止发布。
`;

const LIGHTWEIGHT_LIBRARY_SPEC = `# 校园图书借阅与预约系统 v1.0

编号 LIB-001，轻量业务泛化测试规格。

## 2. 数据与约束
- Loan 包含 loanId、bookId、userId、borrowedAt、dueAt、status、version。时间均为 UTC，毫秒精度。
- 正常路径为 BORROWED → RETURNED。逾期进入 OVERDUE。未登录返回 401，冲突返回 409。

## 3. 模块、接口与验收

### M1 借阅与归还服务
POST /v1/loans 与 POST /v1/loans/{id}/return。
交付前置：无。
- AC-01 同一本书库存为 1 时并发借阅只成功 1 笔，其余返回 409。
- AC-02 归还后库存恢复并进入 RETURNED 终态。

### M2 借阅状态页
GET /v1/loans/{id}。
交付前置：M1。
- AC-03 390 和 1440 像素宽度下归还按钮可点击且无横向滚动。
- AC-04 未登录请求返回 401。
`;

test('断点3 & Wave 0：解析 RET-001 规格并冻结公共契约，变更契约记录版本与影响范围并禁止删除 AC', () => {
  const parsed = parseDesignSpec(RET_001_SPEC);
  assert.equal(parsed.specId, 'RET-001');
  assert.equal(parsed.modules.length, 6);
  assert.equal(parsed.acceptanceCriteria.length, 12);
  assert.ok(parsed.apis.some(a => a.method === 'POST' && a.path === '/v1/returns'));
  assert.ok(parsed.stateMachines.some(sm => sm.states.includes('CHECKING') && sm.states.includes('REFUNDED')));
  assert.ok(parsed.constraints.utcMillis);
  assert.ok(parsed.constraints.integerCurrencyFen);

  const frozen = freezeContract(parsed);
  assert.equal(frozen.version, 1);
  assert.equal(frozen.status, 'frozen');
  assert.equal(frozen.verification.passed, true);
  assert.ok(frozen.technicalDecisions.some(td => td.id === 'TD-TIME-UTC-MS'));

  // 禁止删除业务 AC
  assert.throws(() => applyContractChange(frozen, {
    reason: '尝试删除 AC-12',
    changedModules: ['M6'],
    patch: { acceptanceCriteria: frozen.acceptanceCriteria.slice(0, 11) },
  }), /禁止擅自删除/);

  // 合法契约变更：版本递增并计算传递影响范围
  const { contract: v2, affectedModules } = applyContractChange(frozen, {
    reason: '补充 M1 错误码说明，保持业务规则不变',
    changedModules: ['M1'],
  });
  assert.equal(v2.version, 2);
  assert.notEqual(v2.digest, frozen.digest);
  assert.ok(affectedModules.includes('M1'));
  assert.ok(affectedModules.includes('M3'));
  assert.ok(affectedModules.includes('M6'));
});

test('分层拓扑路由：轻量项目选单 Dev 串行，复杂项目选分层并行，写冲突仅将冲突子集串行化', () => {
  const light = decideTopology({
    stage: 'implementation',
    moduleCount: 2,
    taskCount: 2,
    contractFrozen: true,
    contractVerified: true,
  });
  assert.equal(light.topology, TOPOLOGY_KINDS.SINGLE_DEV_SERIAL);
  assert.equal(light.maxConcurrency, 1);
  assert.equal(light.mergedRoles.lead_dev, 'worker');

  const complex = decideTopology({
    stage: 'implementation',
    moduleCount: 6,
    taskCount: 6,
    predictedFileCount: 14,
    contractFrozen: true,
    contractVerified: true,
    maxConcurrency: 4,
  });
  assert.equal(complex.topology, TOPOLOGY_KINDS.LAYERED_PARALLEL);
  assert.equal(complex.activeRoles.length, Object.keys(AGENT_ROLES).length);

  // 写范围冲突：T1 与 T2 均写 src/shared/store.js，T3 写独立目录 src/ui/
  const tasks = [
    { id: 'T1', writeScopes: ['src/shared/store.js'] },
    { id: 'T2', writeScopes: ['src/shared'] },
    { id: 'T3', writeScopes: ['src/ui'] },
  ];
  const conflicts = detectWriteScopeConflicts(tasks);
  assert.equal(conflicts.length, 1);
  const { waves, conflictLog } = planExecutionWaves(tasks, { T1: [], T2: [], T3: [] }, { maxConcurrency: 4 });
  assert.equal(waves.length, 2);
  // T1 与 T3 互不重叠可并行在 Wave 1，仅冲突的 T2 延后到 Wave 2 串行
  assert.deepEqual(waves[0].taskIds, ['T1', 'T3']);
  assert.deepEqual(waves[1].taskIds, ['T2']);
  assert.equal(conflictLog.length, 1);
});

test('断点1 & 断点7：全局预算与单轮限额自动续跑、崩溃后账本对账不清零、上下文槽位裁剪与产物复用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'se-wf-budget-'));
  try {
    const store = new PersistentBudgetStore({
      runDir: dir,
      runId: 'run-budget-test',
      model: 'deepseek-flash',
      limits: { globalBudgetFen: 500, globalMaxCalls: 20, roundBudgetFen: 200, roundMaxCalls: 2 },
    });
    await store.init();

    // 第 1、2 次在 Round 1
    const c1 = await store.reserveCall({ callId: 'c1', taskId: 'T1', estimatedInputBytes: 500, maxTokens: 500 });
    assert.equal(c1.roundNumber, 1);
    assert.equal(c1.rolledOver, false);
    await c1.settle({ prompt_tokens: 400, completion_tokens: 200 });

    const c2 = await store.reserveCall({ callId: 'c2', taskId: 'T2', estimatedInputBytes: 500, maxTokens: 500 });
    assert.equal(c2.roundNumber, 1);
    await c2.settle({ prompt_tokens: 400, completion_tokens: 200 });

    // 第 3 次自动触发单轮续跑进入 Round 2，不中断且累计调用为 3
    const c3 = await store.reserveCall({ callId: 'c3', taskId: 'T3', estimatedInputBytes: 500, maxTokens: 500 });
    assert.equal(c3.roundNumber, 2);
    assert.equal(c3.rolledOver, true);
    await c3.settle({ prompt_tokens: 400, completion_tokens: 200 });

    assert.equal(store.totalUsage.calls, 3);
    assert.equal(store.roundRollovers.length, 1);
    const savedMicros = store.totalUsage.micros;
    assert.ok(savedMicros > 0);

    // 模拟崩溃重启：重新初始化 PersistentBudgetStore，累计计费不得清零
    const restarted = new PersistentBudgetStore({
      runDir: dir,
      runId: 'run-budget-test',
      model: 'deepseek-flash',
      limits: { globalBudgetFen: 500, globalMaxCalls: 20, roundBudgetFen: 200, roundMaxCalls: 2 },
    });
    await restarted.init();
    assert.equal(restarted.totalUsage.calls, 3);
    assert.equal(restarted.totalUsage.micros, savedMicros);
    assert.equal(restarted.roundNumber, 2);

    // 上下文压缩与产物复用检查
    assert.ok(compressReport('A'.repeat(3000), 500).length <= 530);
    const frozen = freezeContract(parseDesignSpec(LIGHTWEIGHT_LIBRARY_SPEC));
    const ctx = assembleTaskContext({
      frozenContract: frozen,
      task: { id: 'T1', title: 'M1', role: 'worker', moduleId: 'M1', acceptanceIds: ['AC-01'] },
      reworkHistory: ['H'.repeat(4000), 'H'.repeat(4000)],
      tokenBudget: 800,
    });
    assert.ok(ctx.context.architecture_summary.contractDigest === frozen.digest);
    assert.equal(
      canReuseVerifiedArtifact(
        { status: 'done', verified: true, contractDigest: frozen.digest, upstreamDigests: { T0: 'abc' } },
        { contractDigest: frozen.digest, upstreamDigests: { T0: 'abc' } },
      ),
      true,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('断点2 & 断点5：T3 退货资格判定连续失败自动升级（1→2→3→4级）、错误指纹防空转、逐条缺陷核销与防删测守卫', () => {
  const rework = new ReworkEngine({ maxTier1Attempts: 2, maxTotalReworks: 6, maxNoProgress: 4 });
  const fp1 = computeErrorFingerprint({ taskId: 'T3', stage: 'review', message: 'signedAt 注释与正则不一致 at 2026-12-22T00:00:00.000Z' });
  const fp2 = computeErrorFingerprint({ taskId: 'T3', stage: 'review', message: 'signedAt 注释与正则不一致 at 2026-12-22T01:02:03.456Z' });
  assert.equal(fp1, fp2, '时间戳噪声应被归一化为同一错误指纹');

  const d1 = rework.decideNextAction({ taskId: 'T3', stage: 'review', error: new Error('未签收与非法签收时间混淆') });
  assert.equal(d1.tier, 1);
  assert.equal(d1.action, 'rework');

  // 相同错误指纹再次出现 -> 立即升级到二级主 Dev，禁止重复发相同提示词
  const d2 = rework.decideNextAction({ taskId: 'T3', stage: 'review', error: new Error('未签收与非法签收时间混淆') });
  assert.equal(d2.tier, 2);
  assert.equal(d2.role, 'lead_dev');

  // 二级仍未过 -> 自动升级到三级独立评审裁决
  const d3 = rework.decideNextAction({ taskId: 'T3', stage: 'review', error: new Error('边界用例断言口径冲突') });
  assert.equal(d3.tier, 3);
  assert.equal(d3.role, 'review');

  // 三级仍受阻 -> 自动升级到四级 Chief 重规划
  const d4 = rework.decideNextAction({ taskId: 'T3', stage: 'review', error: new Error('依赖任务需拆分') });
  assert.equal(d4.tier, 4);
  assert.equal(d4.role, 'chief');

  // 故障分类区分模型临时故障与业务缺陷
  assert.equal(classifyFailure({ providerStatus: 429, message: 'rate limit' }).kind, FAILURE_KINDS.MODEL_TRANSIENT);
  assert.equal(classifyFailure({ providerStatus: 402, message: 'balance' }).kind, FAILURE_KINDS.MODEL_FATAL);

  // 逐条缺陷核销与防删测守卫
  const ledger = new DefectLedger();
  const [def1, def2] = ledger.recordDefects([
    { description: 'M4 重复退款', requirement_ids: ['AC-12'], defect_type: 'code_defect', target_task: 'T4' },
    { description: 'M5 窄屏按钮遮挡', requirement_ids: ['AC-09', 'AC-12'], defect_type: 'visual_defect', target_task: 'T5' },
  ]);
  assert.throws(() => ledger.closeDefect(def1.defect_id, { verificationEvidence: '无测试', testPassed: false }), /禁止/);
  ledger.closeDefect(def1.defect_id, { verificationEvidence: 'unit.tap passed', testPassed: true });
  assert.equal(ledger.summary().allClosed, false, '仅修一项仍不允许全部关闭');
  ledger.closeDefect(def2.defect_id, { verificationEvidence: 'visual-mobile-390.png passed', testPassed: true });
  assert.equal(ledger.summary().allClosed, true);

  assert.throws(() => guardNoTestWeakening('test("a", ()=>{}); test("b", ()=>{});', 'test("a", ()=>{});', 'a.test.mjs'), /禁止删除/);
  assert.throws(() => guardNoTestWeakening('', 'test.skip("a", ()=>{});', 'a.test.mjs'), /skip/);
});

test('断点4 & 断点6：隔离工作区路径安全、宿主机密钥剥离、脱敏打包校验', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'se-wf-iso-'));
  try {
    const exec = new IsolatedWorkspaceExecutor({ rootDir: dir });
    await exec.init();
    assert.throws(() => exec.resolveSafePath('../outside.txt'), /路径穿越/);
    assert.throws(() => exec.resolveSafePath('.git/config'), /\.git/);
    assert.throws(() => exec.resolveSafePath('C:\\Windows\\win.ini'), /绝对路径/);

    // 剥离宿主机敏感环境变量
    process.env.DEEPSEEK_API_KEY = 'sk-test-should-never-leak-1234567890';
    const env = sanitizedEnv();
    assert.equal(env.DEEPSEEK_API_KEY, undefined);
    delete process.env.DEEPSEEK_API_KEY;

    // 禁止将密钥或 .env 打入交付包
    assert.throws(() => assertCleanForPackaging('.env', 'PORT=3000'), /禁止打包/);
    assert.throws(() => assertCleanForPackaging('src/config.js', 'const k = "sk-1234567890abcdefghijklmno";'), /疑似真实密钥/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('全链路泛化验收（轻量图书借阅系统 LIB-001）：零人工介入完成 6 阶段真实写盘、单测运行、服务启动与干净环境解包冷启复验', async () => {
  const runsDir = await mkdtemp(join(tmpdir(), 'se-wf-gen-'));
  try {
    let reviewCalls = 0;
    // 确定性受控模型适配层（仅用于验证全链路真实工程执行、返工闭环、测试运行、打包与干净冷启）
    const adapter = async ({ taskId, role }) => {
      const usage = { prompt_tokens: 600, completion_tokens: 400 };
      if (taskId === 'WAVE0-CONTRACT') {
        return {
          usage,
          data: {
            summary: '冻结图书借阅共享契约',
            files: [{
              path: 'src/contracts/loanContract.mjs',
              content: `export const LoanStatus = Object.freeze({ BORROWED: 'BORROWED', RETURNED: 'RETURNED', OVERDUE: 'OVERDUE' });\n`,
            }],
          },
        };
      }
      if (role === 'review') {
        reviewCalls += 1;
        // 首次评审模拟发现 M1 缺陷，验证自动返工闭环
        if (taskId === 'T1-REVIEW' && reviewCalls === 1) {
          return {
            usage,
            data: {
              verdict: 'changes_requested',
              summary: '归还接口缺少已归还幂等校验',
              defects: [{
                description: '重复归还应返回 409',
                requirement_ids: ['AC-02'],
                defect_type: 'code_defect',
                files: ['src/modules/m1/loanService.mjs'],
                fix_suggestion: '归还前检查 status === RETURNED',
              }],
            },
          };
        }
        return { usage, data: { verdict: 'pass', summary: '契约与边界核对通过', defects: [] } };
      }
      if (taskId === 'T1') {
        return {
          usage,
          data: {
            summary: '实现借阅与归还服务',
            files: [{
              path: 'src/modules/m1/loan.test.mjs',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { LoanService } from './loanService.mjs';
test('AC-01 借出后不可再次借出', () => {
  const svc = new LoanService();
  assert.equal(svc.borrow('B1','U1').status, 201);
  assert.equal(svc.borrow('B1','U2').status, 409);
});
test('AC-02 归还后重复操作拒绝', () => {
  const svc = new LoanService();
  const { loanId } = svc.borrow('B1','U1').body;
  assert.equal(svc.returnLoan(loanId,'U1').status, 200);
  assert.equal(svc.returnLoan(loanId,'U1').status, 409);
});`,
            }, {
              path: 'src/modules/m1/loanService.mjs',
              content: `import { LoanStatus } from '../../contracts/loanContract.mjs';
export class LoanService {
  constructor() { this.stock = new Map([['B1', 1]]); this.loans = new Map(); this.seq = 0; }
  borrow(bookId, userId) {
    if (!userId) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const left = this.stock.get(bookId) ?? 0;
    if (left <= 0) return { status: 409, body: { error: 'OUT_OF_STOCK' } };
    this.stock.set(bookId, left - 1);
    const loan = { loanId: 'L' + (++this.seq), bookId, userId, status: LoanStatus.BORROWED, version: 1 };
    this.loans.set(loan.loanId, loan);
    return { status: 201, body: loan };
  }
  returnLoan(loanId, userId) {
    if (!userId) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const loan = this.loans.get(loanId);
    if (!loan) return { status: 404, body: { error: 'NOT_FOUND' } };
    if (loan.status === LoanStatus.RETURNED) return { status: 409, body: { error: 'ALREADY_RETURNED' } };
    loan.status = LoanStatus.RETURNED;
    loan.version += 1;
    this.stock.set(loan.bookId, (this.stock.get(loan.bookId) ?? 0) + 1);
    return { status: 200, body: loan };
  }
  getLoan(loanId, userId) {
    if (!userId) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const loan = this.loans.get(loanId);
    return loan ? { status: 200, body: loan } : { status: 404, body: { error: 'NOT_FOUND' } };
  }
}
`,
            }],
          },
        };
      }
      if (taskId === 'T2') {
        return {
          usage,
          data: {
            summary: '实现借阅状态页',
            files: [{
              path: 'src/ui/m2/page.test.mjs',
              content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LoanService } from '../../modules/m1/loanService.mjs';
test('AC-03 归还按钮', () => assert.match(readFileSync('public/index.html','utf8'), /<button id="return-btn"/));
test('AC-04 未登录不能读取详情', () => assert.equal(new LoanService().getLoan('L1','').status,401));`,
            }, {
              path: 'public/index.html',
              content: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>图书借阅</title><style>body{margin:0;padding:16px;font-family:sans-serif;max-width:100%;overflow-x:hidden;}button{padding:10px 16px;}</style></head><body><h1>校园图书借阅</h1><button id="return-btn" type="button">归还图书</button></body></html>`,
            }],
          },
        };
      }
      if (taskId === 'INTEGRATION-ASSEMBLE') {
        return {
          usage,
          data: {
            summary: '组装 HTTP 服务与全量 AC 自动化测试',
            entryServerFile: 'src/server.mjs',
            healthPath: '/health',
            testFiles: ['tests/loan.test.mjs'],
            files: [
              {
                path: 'package.json',
                content: JSON.stringify({ name: 'lib-001', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.mjs', test: 'node --test' } }, null, 2),
              },
              {
                path: 'src/server.mjs',
                content: `import { createServer as http } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LoanService } from './modules/m1/loanService.mjs';
const htmlPath = fileURLToPath(new URL('../public/index.html', import.meta.url));
export function createServer() {
  const svc = new LoanService();
  return http(async (req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ok:true})); }
  if (req.url === '/') { res.writeHead(200, {'Content-Type':'text/html;charset=utf-8'}); return res.end(await readFile(htmlPath, 'utf8')); }
  const [,version,resource,id,op] = req.url.split('/');
  const user = req.headers['x-user'];
  if (version === 'v1' && resource === 'loans') {
    const reply = req.method === 'GET' ? svc.getLoan(id,user)
      : op === 'return' ? svc.returnLoan(id,user) : svc.borrow(req.headers['x-book'],user);
    res.writeHead(reply.status, {'content-type':'application/json'});
    return res.end(JSON.stringify(reply.body));
  }
  res.writeHead(404); res.end('not found');
  });
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) createServer().listen(Number(process.env.PORT || 3000), '127.0.0.1');
`,
              },
              {
                path: 'tests/loan.test.mjs',
                content: `import test from 'node:test';
import assert from 'node:assert/strict';
import { LoanService } from '../src/modules/m1/loanService.mjs';
import { createServer } from '../src/server.mjs';

async function open(t) {
  const server = createServer();
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}
const borrow = (url,user) => fetch(url + '/v1/loans', {method:'POST',headers:{'x-user':user,'x-book':'B1'}});
test('AC-01 库存为1时并发借阅仅成功1笔其余返回409', async t => {
  const url = await open(t);
  const replies = await Promise.all([borrow(url, 'U1'), borrow(url, 'U2')]);
  assert.deepEqual(replies.map(r => r.status).sort(), [201,409]);
});

test('AC-02 归还后库存恢复并进入 RETURNED 终态', async t => {
  const url = await open(t);
  const {loanId} = await (await borrow(url,'U1')).json();
  const headers = {'x-user':'U1'};
  const detail = url + '/v1/loans/' + loanId;
  const ret = await fetch(detail + '/return',{method:'POST',headers});
  assert.equal(ret.status, 200);
  assert.equal((await ret.json()).status, 'RETURNED');
  assert.equal((await (await fetch(detail,{headers})).json()).status,'RETURNED');
  assert.equal((await borrow(url,'U2')).status,201);
});

test('AC-03 页面结构包含归还按钮且无横向溢出样式', async t => {
  const html = await (await fetch(await open(t))).text();
  assert.match(html, /<button id="return-btn"/);
  assert.match(html, /overflow-x:hidden/);
});

test('AC-04 未登录请求返回 401', async t => {
  assert.equal((await fetch(await open(t) + '/v1/loans/L1')).status, 401);
  const svc = new LoanService();
  assert.equal(svc.borrow('B1', '').status, 401);
  assert.equal(svc.getLoan('L1', '').status, 401);
});
`,
              },
            ],
          },
        };
      }
      throw new Error('Unexpected task: ' + taskId);
    };

    const orch = new FullAutoOrchestrator({
      baseRunsDir: runsDir,
      specText: LIGHTWEIGHT_LIBRARY_SPEC,
      llmAdapter: adapter,
      limits: { globalBudgetFen: 500, roundMaxCalls: 3 },
      enableVisualCheck: false, // 沙箱内单元测试关闭浏览器，真实验收脚本另行开启双视口无头浏览器
    });

    const snap = await orch.run();
    assert.equal(snap.status, 'delivered', `应交付成功，实际：${snap.stopReason}`);
    assert.equal(snap.topologyDecisions.at(-1).topology, TOPOLOGY_KINDS.SINGLE_DEV_SERIAL);
    assert.equal(snap.testSuites[0].passed, 4);
    assert.equal(snap.testSuites[1].passed, 4);
    assert.equal(snap.metrics.passedTests, 8);
    assert.equal(snap.testSuites[0].httpCoverage.length, 3);
    assert.ok(snap.testSuites[0].httpCoverage.every(r => r.statuses.some(s => s >= 200 && s < 300)));
    assert.equal(snap.metrics.acPassed, 4);
    assert.equal(snap.defectSummary.total, 1);
    assert.equal(snap.defectSummary.closed, 1);
    assert.ok(snap.budget.roundRollovers.length >= 1, '应自动触发单轮续跑而未中断');
    assert.equal(snap.deliveryVerification.passed, true);
    assert.equal(snap.deliveryVerification.coldStartPassed, true);
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});
