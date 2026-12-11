# 3 号交给 4 号 · 单 DEV 与分层 DEV 执行

## 确认交接基线

从 2 号的校园活动报名示例起步，把 `examples/router-spec.json` 复制成可执行基线 [campus.confirmed.json](../case/spec/campus.confirmed.json)：D1／D2、两条 `contract` 和 AC-01 至 AC-05 原文不动，只补了执行需要的 `reference`（ENT 数据、BND 边界、PG 页面）。1 号与 2 号的文件未改动。

本轮把两个模块接到 [project-router.mjs](../project-router.mjs) 的 `dispatchModule(state, moduleId, runner)`，用真实模块执行器替换 `mockModuleRunner`，Router 中记为 `executor=agent`、`provenance=agent`。名额变更走 `requestModuleChange` → `resolveModuleChange` → 重新派发，与 2 号演示的审批链一致。

## 本轮交付

| 交付 | 位置 | 说明 |
| --- | --- | --- |
| 可启动案例应用 | [`case/app/`](../case/app) | 活动管理 + 报名管理；`node case/app/server.mjs` 后打开 http://127.0.0.1:8787/ |
| 分层 DEV 运行记录 | [`case/records/layered-dev/run.json`](../case/records/layered-dev/run.json) | 主 DEV + 6 个 Worker 任务、两次模块派发、CR1 重交 |
| 单 DEV 运行记录 | [`case/records/single-dev/run.json`](../case/records/single-dev/run.json) | 同一任务集的串行执行记录 |
| 运行摘要 | [`layered summary`](../case/records/layered-dev/summary.md)、[`single summary`](../case/records/single-dev/summary.md) | 便于快速核对 |
| 可视化报告 | [`case/records/report.html`](../case/records/report.html) | 两种模式对照、任务交接、CR1 与事件日志 |
| 截图 | [`case/records/screenshots/`](../case/records/screenshots) | 学生页、报名成功、组织者名单、390px 窄屏、报告四节 |
| 名额接口变更 | CR1（见下文） | quota.v1 → quota.v2，D1／D2 均按 v2 重交 |

两种模式最终交付同一份应用、通过同一套 73 条断言；差别在执行者结构、交接记录与复核方式。

## 启动、复跑与测试

需要 Node.js 22 或更新版本，无需安装依赖。

```sh
node case/app/server.mjs          # 案例应用，默认 8787
node case/run-layered-dev.mjs     # 分层 DEV，写 layered-dev/run.json
node case/run-single-dev.mjs      # 单 DEV，写 single-dev/run.json
node case/build-report.mjs        # 重新生成 report.html
node case/tools/shots.mjs         # 重新截图（本机 Chrome）
npm test                          # 原工作台回归 + 本案例 8 条测试
```

身份用请求头模拟，不做登录页：

| 身份 | 请求头 | 可做什么 |
| --- | --- | --- |
| 学生 2026001 | `X-User-Id: 2026001`、`X-User-Role: student` | 看活动、报名；重复报名返回 duplicate |
| 组织者 T1001 | `X-User-Id: T1001`、`X-User-Role: organizer` | 配置活动、查看/导出 ACT-1001、ACT-1002 名单 |
| 组织者 T2002 | `X-User-Id: T2002`、`X-User-Role: organizer` | 只能看 ACT-1003 名单 |

页面上也提供身份切换。种子数据固定：ACT-1001 剩 10／12，ACT-1002 已满 0／2，ACT-1003 剩 30／30。

## 两个模块、六个任务

| 任务 | 模块 | 交付文件 | 验收 | 自检（v1 → v2） |
| --- | --- | --- | --- | --- |
| D1-T1 名额存储与原子占用 | 活动管理 | `modules/activity/quota-store.mjs` | AC-02 | 7/7 → 9/9 |
| D1-T2 活动配置与详情接口 | 活动管理 | `activity-service.mjs`、`routes.mjs`、`data/seed.mjs` | AC-01 | 6/6 → 7/7 |
| D1-T3 页面外壳与活动展示 | 活动管理 | `server.mjs`、`public/index.html`、`style.css`、`app.js` | AC-01 | 5/5 → 6/6 |
| D2-T1 报名提交与名额占用 | 报名管理 | `registration/index.mjs`、`registration-service.mjs`、`routes.mjs`、`data/seed-registrations.mjs` | AC-03、AC-04 | 4/4 → 5/5 |
| D2-T2 名单查询、CSV 与鉴权 | 报名管理 | `modules/registration/roster.mjs` | AC-05 | 4/4 → 5/5 |
| D2-T3 报名与名单页面 | 报名管理 | `public/registration.js`、`registration.css` | AC-03、AC-04、AC-05 | 7/7 → 8/8 |

**分层模式。** 每个模块由主 DEV 接单、冻结契约、列出 Worker 任务；Worker 只收到任务声明依赖闭包内的上游文件、任务说明和边界；主 DEV 复核 Worker 交付的文件清单与自检结果，再重跑最后一个集成任务作为模块自检。D2 的主 DEV 还额外收到 D1 当前版本的全部文件（`modules/activity/*`、`server.mjs`、页面与种子）。

**单 DEV 模式。** 同一个执行者按同样顺序做同样的 6 个任务，每次拿到当前工作区全部文件，没有主 DEV 复核。两种模式的模块自检都是真实起服务、走 API 断言，不是对着文件猜。

## 任务实际收到的交接内容

每个任务的 `handoff` 记录包含：

- `contract`、`upstreamContracts`：本任务执行时的接口约定；D2 任务另带 D1 的冻结契约。
- `instructions`、`acceptance`、`boundaries`、`reference`：任务说明、验收编号、任务边界与规格补充（身份、内存存储、单进程并发、390px 适配）。
- `inputs[]`：文件路径、来源（同模块上游任务／D1 模块交付 v2／累计上下文）、`sha256`、字节数与完整正文。

例如 v2 的 D2-T1 收到 8 个 D1 文件（含 `quota-store.mjs` v2 正文与摘要）后才开始改造消费端；D1-T3 收到 T1+T2 共 4 个文件。报告「交接内容」页把这份交接包、Worker 交付的 `registration-service.mjs` 和 5 条自检证据并排展示。

查看位置：`run.json → moduleRuns[].tasks[].handoff`，或报告 `?section=handoff`。完整文件正文也保存在交接输入里，可直接复核摘要。

## 名额接口变更 CR1

```text
quota.v1：readQuota(activityId) 返回 { remaining: 非负整数 }。
          reserveSeat(activityId, studentId) 原子占用名额，返回 reserved、duplicate 或 full。

quota.v2：readQuota(activityId) 返回 { remaining, capacity, version: 2 }。
          reserveSeat(activityId, studentId) 返回 { result: reserved | duplicate | full, remaining }。
```

流程：

1. 分层模式下由活动管理主 DEV 提案（单 DEV 模式由单 DEV 提案），Router 将 D1、D2 置为 `suspended`。
2. 人工审批（演练）批准，D1／D2 升到 revision 2，v1 交付进入 `changes[0].invalidated` 保留可查。
3. D1 按 v2 重交：`quota-store` 的 `read` 增加 capacity／version，`reserve` 返回结构化结果。
4. D2 的 D2-T1 按交接到的 v2 契约改造消费端：从字符串比较改为读取 `{ result, remaining }`；名单与页面文件不变，但按 v2 重新验收。
5. 最终 D1、D2 都是 `completed`，共 4 次派发、73 条断言全部通过。

v1/v2 差异只出现在 `quota-store.mjs` 与 `registration-service.mjs` 两个文件；报告里给出了逐行差异，测试 `case/test/execution.test.mjs` 也核对了 v2 交接包里 `VERSION = 2` 与消费端改造。

## 两种模式对照

| 维度 | 分层 DEV | 单 DEV |
| --- | --- | --- |
| 执行者 | 2 名主 DEV + 6 个 Worker 任务 | 1 名 DEV 串行 |
| 任务上下文 | 依赖闭包内的上游文件 + 冻结契约 | 当前工作区全部文件 |
| 交接记录 | 每次派发都记录任务说明、边界、文件与摘要 | 记录累计上下文 |
| 复核 | 主 DEV 逐任务 findings + 集成自检 | 无独立复核 |
| 变更提案人 | 活动管理主 DEV | 单 DEV |
| 任务执行记录 | 12 条（6 任务 × 2 修订） | 12 条 |
| 交接输入文件次数 | 76 | 76 |
| 自检断言 | 73/73 | 73/73 |
| 最终应用 | 同一份 `case/app` | 同一份 `case/app` |

本例任务少、文件少，两种模式的文件集最终一致；分层模式多出来的是每次派发的结构化交接与主 DEV 复核记录，单 DEV 模式多出来的是连续会话的累计上下文。任务规模变大时，前者的输入面更容易控制，后者更容易出现「顺手改了没人知道」。

## 给 4 号的接棒验收

- [ ] `node case/app/server.mjs` 能启动；首页有 3 个活动、名额徽标和报名区。
- [ ] AC-01：活动列表与详情显示标题、开始时间、剩余名额；顶部与详情显示「名额契约 v2」，接口返回 `capacity`、`version`。
- [ ] AC-02：以组织者创建 1 个名额的活动，两个学生并发提交，最多一个 reserved；名单只有 1 条。
- [ ] AC-03：同一学生重复提交只产生 1 条记录，第二次返回 duplicate。
- [ ] AC-04：ACT-1002 启动即满员，提交返回 full，名单仍为 2 条。
- [ ] AC-05：T1001 打开 ACT-1001 名单并导出 CSV（含学号、报名时间）；学生或 T2002 访问名单返回 403。
- [ ] 390px 窄屏：标题、身份、列表、详情、报名按钮不溢出；可直接复查截图 `04-案例应用-窄屏390.png`。
- [ ] 打开两份 `run.json`，确认 `moduleRuns[].tasks[].handoff.inputs` 有完整正文与摘要，`change` 记录 CR1 的批准、失效与重交。
- [ ] 独立测试、浏览器 E2E、缺陷台账与评审按课堂分工由 4 号、5 号继续；本目录不替它们下结论。

## 已知边界

1. **执行器是本机确定性 DEV，不是 DeepSeek Agent。** 本轮没有 API 密钥，执行器按任务物化已编写的实现文件并运行真实自检；Router 里的 `executor=agent` 只表示「非模拟交付」，运行记录里 `executor.kind=local-deterministic` 已写明。分层／串行结构、交接包、版本与自检结果都是真实的。
2. **存储是进程内存。** 重启回到种子数据，不接数据库；CSV 导出不落盘。
3. **并发只覆盖单进程。** `reserve` 在同步临界区内完成检查与写入；多实例部署需要分布式锁，见 BND-3。
4. **身份是请求头模拟。** 没有登录、会话和密码校验；页面切换身份只用于演示。
5. **不替代 4／5／6 号。** 独立测试、视觉审查、缺陷台账、Review 逐条核销、部署与总验收都不在本轮；本轮只保证可启动应用、两种模式运行记录和任务交接内容可复核。

## 文件索引

| 路径 | 内容 |
| --- | --- |
| `case/app/` | 案例应用（D1、D2、页面、种子） |
| `case/spec/campus.confirmed.json` | 执行基线（沿用 2 号模块与验收编号） |
| `case/dev/tasks.mjs` | 6 个任务、文件归属、交接说明、AC 映射 |
| `case/dev/checks.mjs` | 每个任务的真实自检（起服务、并发、鉴权、CSV） |
| `case/dev/runner.mjs` | 单 DEV／主 DEV+Worker 执行与模块证据 |
| `case/dev/run-modes.mjs` | Router 派发、CR1 审批、记录汇总 |
| `case/run-layered-dev.mjs`、`case/run-single-dev.mjs` | 两种模式的入口 |
| `case/records/report.html` | 可视化报告 |
| `case/records/screenshots/` | 交付截图 |
| `case/tools/shots.mjs` | 用 Chrome CDP 重新截图 |
| `case/test/` | 应用、执行、记录三类测试 |
