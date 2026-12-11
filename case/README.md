# case/｜三号：单 DEV 与分层 DEV 执行

本目录是课堂作业 3 号（单 DEV 与分层 DEV 执行）的交付：把 2 号的「校园活动报名」D1 活动管理、D2 报名管理接到现有 Router，分别用「单 DEV 串行」和「模块主 DEV + Worker」执行，完成一次名额接口变更，并留下可复核的运行记录与可启动应用。

## 先看什么

1. [`docs/3号单DEV与分层DEV交接.md`](../docs/3号单DEV与分层DEV交接.md)：交接说明、任务表、CR1、给 4 号的验收清单与已知边界。
2. [`records/report.html`](records/report.html)：两种模式的对照、任务交接内容与事件日志。
3. [`records/screenshots/`](records/screenshots)：学生页、报名成功、组织者名单、390px 窄屏和报告截图。

## 启动与复跑

```sh
node case/app/server.mjs          # http://127.0.0.1:8787/
node case/run-layered-dev.mjs     # 写 records/layered-dev/run.json
node case/run-single-dev.mjs      # 写 records/single-dev/run.json
node case/build-report.mjs        # 重新生成 records/report.html
node case/tools/shots.mjs         # 需要本机 Chrome，重新生成截图
npm test                          # 含 case/test 的应用、执行与记录测试
```

Windows 也可双击根目录的 `Start-Campus.cmd`。

## 目录

| 路径 | 内容 |
| --- | --- |
| `app/` | 可启动案例应用：`server.mjs`、`modules/activity`、`modules/registration`、`public/`、`data/` |
| `spec/campus.confirmed.json` | 执行基线：沿用 2 号 D1／D2、contract 与 AC-01～AC-05，补 reference 边界 |
| `dev/tasks.mjs` | 6 个任务、文件归属、交接说明、AC 与任务映射 |
| `dev/checks.mjs` | 每个任务的自检：真实 import、起服务、并发、鉴权、CSV |
| `dev/runner.mjs` | 单 DEV / 主 DEV + Worker 两种执行方式与模块证据 |
| `dev/run-modes.mjs` | Router 派发、CR1 审批与记录汇总 |
| `dev/v1/` | 名额接口变更前的两个实现文件（quota-store、registration-service） |
| `records/` | 运行记录、Markdown 摘要、报告、截图 |
| `test/` | 应用 API、两种执行模式、记录完整性测试 |
| `tools/` | Chrome CDP 截图工具 |

## 身份

- 学生：`X-User-Id: 2026001`、`X-User-Role: student`
- 组织者：`X-User-Id: T1001`（ACT-1001／ACT-1002）、`T2002`（ACT-1003），`X-User-Role: organizer`

种子数据固定，服务重启即恢复；存储是进程内存，不接数据库。
