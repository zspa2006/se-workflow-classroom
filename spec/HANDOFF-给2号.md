# 接棒给二号：怎么读这份规格

一号任务（旧版实测与设计规格）的交付物。二号要做「主 Router 与跨模块协调」，从这份规格起步。

## 先复验交付物

在仓库根目录执行 `node spec/tools/check-handoff.mjs`。脚本在临时目录重建确认稿和旧版输入，检查五类异常并与仓库文件比对。当前版本应显示 `288 checks, 0 failed` 和两行 `PASS`，详见[运行记录](experiments/evidence/handoff.txt)。通用校验器支持草稿，接棒时还要检查确认状态、非空摘要及所有待决事项。

## 你拿到什么

| 文件 | 用途 | 什么时候读 |
| --- | --- | --- |
| `cases/travel/spec.confirmed.json` | **完整规格，已确认（v1.0）**。给人和机器读的全量数据 | 全程 |
| `cases/travel/legacy-input.json` | 旧版能直接吃的 `requirements` + `design` 两个对象 | 要送旧版工作台或离线回放时 |
| `cases/travel/spec.brief.md` | ≤4000 字的规格正文（工作台输入框有硬上限） | 粘进工作台 `/api/decompose` |
| `cases/travel/spec.json` | 确认前草稿（v0.9，含 4 条待确认项） | 要看「确认改了什么」时 |
| `tools/validate-spec.mjs` | 导入校验器，288 项判定 | 你接手前先跑一次 |
| `tools/to-legacy.mjs` | 完整规格 → 旧版视图 + 正文 | 规格改版后重新生成 |
| `tools/diff-spec.mjs` | 两版逐字段对比 | 规格改版后留痕 |

## 三步导入

```bash
# 1. 校验：确认你读到的是已确认版本，且摘要与内容一致
node spec/tools/validate-spec.mjs spec/cases/travel/spec.confirmed.json
# 期望：判定=通过，288 项，不通过 0，status=confirmed，摘要 sha256:479b249e…

# 2. 转旧版视图（规格没改就不用重跑，仓库里已生成）
node spec/tools/to-legacy.mjs spec/cases/travel/spec.confirmed.json spec/cases/travel
# 期望：需求 6 条、模块 4 个、正文 ≤4000 字、旧版校验通过（validateRequirements + validateDesign）

# 3. 把 legacy-input.json 的 requirements 与 design 送进旧版链路，或把 spec.brief.md 粘进工作台
```

如果你拿到的是 `status=review` 或 `status=stale` 的版本，**不要用它拆任务**：
先退回一号，或按 `open[]` 里写明的 owner 去要裁定。校验器会直接挡住「已确认但仍有待确认项」的规格。

## 一、模块划分（你要协调的四个单元）

| 模块 | 旧版编号 | 负责需求 | 一句话职责 |
| --- | --- | --- | --- |
| MOD-1 录入与校验 | D1 | R1 | 把表单变成合法 Trip，或给行级错误；不做排程 |
| MOD-2 分配引擎（纯函数） | D2 | R2、R3、R4 | 一次 `allocate(trip)` 得到 Plan；无 DOM、无存储 |
| MOD-3 行程展示 | D3 | R4、R5 | 把 Plan 渲染成按天卡片与未排入区；不修改 Plan |
| MOD-4 移动与撤销 | D4 | R6 | 一次移动的合法性、前后状态与一步撤销 |

依赖关系：`MOD-3 → MOD-2`，`MOD-4 → MOD-2`。MOD-1 与 MOD-2 之间是**数据契约依赖**，不是实现依赖：
MOD-1 产出 Trip 结构后，MOD-2 可以在替身数据上独立开工（这正好对上你任务里「用模拟 Worker 验证依赖等待」那条）。

## 二、接口约定（模块 contract 三件套）

| 模块 | inputs | outputs | errors |
| --- | --- | --- | --- |
| MOD-1 | `formState: {days: string, spots: [{name: string, hours: string}]}` | `trip: {days: integer, spots: [{name: string, hours: number}]}`、`errors: [{field, message}]` | `E_DAYS_INVALID`、`E_SPOT_HOURS_INVALID`、`E_EMPTY_SPOTS` |
| MOD-2 | `trip: {days: integer, spots: [{name: string, hours: number}]}` | `plan: {days: [{dayIndex, items: [{name, hours}], totalHours}], unscheduled: [{name, hours, reason}], merged: [{name, kept, dropped}]}` | `E_EMPTY_SPOTS`、`E_DAYS_OUT_OF_RANGE` |
| MOD-3 | `plan: Plan` | `dom: 每天卡片 {items, totalHours, overLabel}`、`unscheduledView: {count, items[]}` | `E_PLAN_INVALID` |
| MOD-4 | `plan: Plan`、`move: {fromDay, toDay, spotName}` | `plan: Plan`（新实例）、`notice: {kind: 'overLimit', excessHours} \| null`、`undoable: true` | `E_TARGET_DAY_INVALID`、`E_SPOT_NOT_IN_DAY` |

协调要点：

1. **MOD-2 是唯一可以直接跑单元测试的模块**（纯函数、无副作用）。三号拆分时它应当是最先冻结接口、最先能测的一块。
2. 冻结顺序建议：MOD-2 的 `allocate(trip)` 签名 → MOD-1 的 Trip 结构 → MOD-3/MOD-4。理由写在各模块 `dependencies` 里，不是拍的。
3. 旧版 `design.contract` 字段有 600 字上限（实测见 `experiments/evidence/probe-legacy.md` F5），
   完整契约以 `spec.confirmed.json` 为准；`legacy-input.json` 里是压缩版，压缩项由脚本报告，不会静默丢。

## 三、编号化验收条件（跨版本稳定的引用）

旧版只有 `TC1/TC2…`，而且 **TC 编号按测试任务的数组顺序生成**：插入一个测试任务，全部 TC 编号整体移位
（实测 F6）。所以：

- 引用验收请用 **AC 编号**（`AC-1`–`AC-8`），它钉在需求与规则上，不随排程变。
- `TC` 只当本次运行的运行编号；四号写用例时按 `AC-x` 取，再让它由排程分配 TC。

| 验收 | 需求 | 规则 | 期望值要点 | 草稿态是否被阻塞 |
| --- | --- | --- | --- | --- |
| AC-1 | R1 | RULE-6 | 天数 1.5 → 按钮 disabled + 红字，停留录入页 | 否 |
| AC-2 | R2 | RULE-4、RULE-5 | 两天「公园 6、博物馆 2」→ 第 1 天 8、第 2 天 0 | OPEN-4 |
| AC-3 | R2、R4 | RULE-4、RULE-5 | 两天「A4、B4、C4」→ 8／4，无越界标签 | OPEN-4 |
| AC-4 | R3 | RULE-1 | 两天「博物馆 2、博物馆 5、公园 6」→ 第 1 天博物馆 2 + 公园 6 = 8，第 2 天空，提示合并 1 条 | OPEN-1 |
| AC-5 | R4 | RULE-5 | 一天「大峡谷 9 小时」→ 未排入 1 条，原因「单日超过 8 小时上限」 | 否 |
| AC-6 | R5、R6 | RULE-2、RULE-3 | 8／2 状态把 2 小时移到第 1 天 → 10／0，出现「超出上限 2 小时」 | OPEN-2 |
| AC-7 | R6 | RULE-2 | 承接 AC-6 点撤销 → 恢复 8／2，标签消失 | OPEN-2 |
| AC-8 | R4 | （noRule，理由已写） | 全部排入时显示「全部景点已排入」 | 否 |

v1.0 里 4 条待确认项已裁定（保留首次、允许超时并提示、0.5 网格／1–14 天、按录入顺序贪心），
所以上表 8 条验收现在都可直接派工；`blockedBy` 已清空。裁定记录在 `decisions.json` 与 `open[].chosen`。

## 四、接棒验收清单（你来自检，能勾完才算接住）

- [ ] 跑 `validate-spec.mjs`，看到 `判定=通过`、`status=confirmed`，摘要与本文开头一致。
- [ ] 能在 `spec.confirmed.json` 里指出 **4 个模块**及其 `dependencies`，并说出 MOD-2 为什么可以先行开工。
- [ ] 能背出（或查表）MOD-2 的 `inputs/outputs/errors`，并知道 `E_DAYS_OUT_OF_RANGE` 由谁触发。
- [ ] 能按 `AC-x` 找到对应需求与规则，并说明为什么不能用 `TC` 编号做跨版本引用。
- [ ] 能说出 4 条已裁定决定各自锁定了哪条验收（OPEN-1→AC-4、OPEN-2→AC-6/7、OPEN-3→AC-1、OPEN-4→AC-2/3）。
- [ ] 规格若要改（比如成员2 推翻「保留首次」）：先改 `spec.json` → 重跑 `apply-decision` → `to-legacy` → 比较 `diff-spec`
      两版差异，再决定下游哪些任务失效。**不要直接改 `legacy-input.json`**，那是生成物。

## 五、一号不做、你可以直接接的部分

- 不做任务拆分与批次排程（三号）。
- 不做实现与测试执行（五号后的执行与独立测试）。
- 不做评审与缺陷台账（五号）。
- 规格里的 `open` 已全部裁定；若你在协调中发现新的真歧义，**加一条 `open` 并指定 owner**，
  不要在现场口头定下来——口头决定没有编号，下一轮没人能追。

## 六、已知风险（我留给你，不藏）

1. 工作台规格输入有 4000 字硬上限，`spec.brief.md` 已压到 3753 字；再加需求会超限，需要拆规格或换输入方式。
2. 旧版 `design.contract` 上限 600 字、`design` 上限 800 字，复杂契约只能压缩，完整版在 `spec.confirmed.json`。
3. 两份样例可离线比较字段覆盖情况。原始模型请求和响应尚未核实，模型来源及调用成本待在线复跑确认。
