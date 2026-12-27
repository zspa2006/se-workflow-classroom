export const syncRule = '修改模块导出名、签名、字段名或 DOM ID 时，必须在同一轮同步输出所有关联文件（含使用方与测试）的完整内容，禁止只改一半。禁止复制、改写 src/contracts 下的唯一冻结契约。';

const testRule = '只用 Node.js 内置模块与 ESM，测试文件名 *.test.mjs，用 node:test + node:assert/strict，每个 test 顶层独立，名称以对应的原始验收编号（如 AC-01）开头。断言真实执行结果，禁止占位、跳过、恒真断言或只检查源码关键字。测试用可控时钟，禁止真实长等待。导入不得启动服务；若创建 HTTP Server，监听临时端口并用 t.after 等待 server.close()，清理 setInterval、句柄和未完成的 Promise。';

export const architectRule = '只写 src/contracts/shared.mjs。为各模块约定一致的注入式内存数据结构、工厂、函数签名、HTTP 身份头、枚举、请求响应及固定演示数据。演示时间基于注入时钟动态构造，明确各角色的合法数据、权限与审计字段，避免固定日期随时间失效。将模块协作接口在契约注释中写清，具体业务留给各模块。用原生 Node ESM，无第三方依赖，不启动服务。';

export function workerRules(task, tier) {
  const common = [syncRule, testRule, '只在 task_spec.writeScopes 内写文件。提供可独立运行的自检测试。业务时间的函数入参、存储、HTTP 传输均须遵从契约并明确区分 ISO 字符串和解析后的数值，严禁重复转换。不要生成 package.json 或启动入口，由后续集成统一组装。各模块必须可以共用同一个注入的存储实例。功能内聚，每个任务只包含职责内的实现和覆盖该任务 AC 的精炼测试，禁止自创新需求、重复构建编排器或其他模块。不要写额外无编号用例。'];
  if (task.kind === 'frontend') {
    common.push('前端严格仅输出四个文件 public/index.html、public/styles.css、public/app.js 和一份 *.test.mjs。通过简洁原生 HTML 表单与紧凑 CSS 实现全部页面，四个文件合计尽量在 300 行内。app.js 用 type=module，直接 fetch 规格的真实相对 API，正确携带身份。列表和操作对象须由服务端响应驱动，禁止在浏览器写死演示队列或用固定成功状态替代请求。禁止浏览器导入 src、禁止 public/contracts，禁止额外视图拆分。静态声明所有 DOM ID，直接用 document.getElementById，禁止动态拼装 ID。设置 viewport 为 width=device-width,initial-scale=1，初始页就要有可点击操作，适配窄屏。动态初始化时用 aria-busy=true 表示正在加载，获取真实身份、列表和当前记录后再解锁控件。业务写入期间禁用重复提交，并在 finally 解锁，成功和异常后均可重试。切换角色后重新读取服务端状态，使用同一记录的最新版本。提供稳定且可选择的控件和可见状态。纯逻辑直接从 app.js 导出，用 typeof document 保护初始化。自检单独放在 src/ui 下指定目录，用 Node 内置模块和模拟响应测试实际逻辑，无需浏览器、网络或外部 DOM 库。');
    if (tier >= 3) common.push('重新规划整个页面，把分散视图合入 app.js，已有纯逻辑模块仅保留兼容导出。完整重写关联文件和测试。');
  } else if (task.kind === 'verification') {
    common.push('本阶段只写一个小型纯函数模块和一个自检文件（推荐合计 150 行内）。实现可复用的验证与归因逻辑，单测通过依赖注入验证判定和异常组合，不能依赖尚未生成的服务器、端口或浏览器。真实 HTTP 联调和浏览器由集成、交付阶段执行。');
  } else {
    common.push('尽量仅一个业务模块加一个自检文件。提供可被服务器直接调用的业务导出，使用契约规定的数据结构与函数名，外部依赖注入。');
  }
  return common.join('\n');
}

export const reviewRule = '只核对当前任务自身职责。HTTP 入口、实际模块接线、真实浏览器和压测由后续集成交付统一执行，禁止因这些未执行判定模块缺陷。需要假设外部模块、联调结果或浏览器行为的疑问归为 minor 并注明待验 AC。每个 blocker 给出具体可复现反例与对应的规格原句。复查轮次聚焦已有阻塞项及本轮引入的回归。';

export const integrationRule = [
  syncRule, testRule,
  'requiredHttpRoutes 中每个方法与路径必须在独立集成测试中至少有一次真实 2xx 往返，校验返回数据与状态变化。测试进程内直接导入 src/server.mjs 的 createServer，以 127.0.0.1 临时端口发起请求。用上游响应中的真实编号和最新版本构造后续请求，保证各角色有相应的可用数据。禁止使用假服务器、拦截 fetch 或只调内部函数来替代 HTTP。每一条规格 AC 都要有独立的顶层测试。',
  '组装 package.json (type=module, start 与 test 脚本)、src/server.mjs、tests/acceptance.test.mjs。服务器用 node:http，导出 createServer() 返回未监听的 Server，仅直接运行模块时用 pathToFileURL(process.argv[1]).href === import.meta.url 判断，监听 Number(process.env.PORT || 3000)，127.0.0.1，GET /health 返回 200。禁止依赖第三方包。',
  '按实际模块源码调用各真实业务模块，连通所有规格 API、角色身份、状态推进、模拟渠道与固定测试数据，使用同一份共享存储，禁止重新实现替代模块或伪造结果。按 public/index.html 和 app.js 真实请求挂载 / 与全部静态文件，正确 MIME，不暴露源码。确保初始页可用。演示数据按注入时钟生成，初始操作需有可用数据。核对每个页面操作的实际请求和权限，禁止测试专用鉴权后门。',
  '避免大段注释，尽量控制集成测试在 250 行以内，先确认每个导入名称确实导出。tests/acceptance.test.mjs 必须独立逐条覆盖全部 AC，名称用标准编号。使用真实 HTTP（导入 createServer、listen(0)、fetch）验证所有声明路由与主流程，结合真实模块注入受控时钟和失败分支。页面用实际视图函数或 DOM 行为测试，浏览器几何另由交付阶段检查，禁止将手写的可点击、无遮挡等布尔值用作实际页面通过的证据。不得删除已有文件或测试。除各验收编号本身外，不要编写无编号用例。测试脚本执行 node --test 全量回归。',
  '每条测试隔离状态。使用可注入的独立存储，演示页面使用的种子数据不应污染测试。验证创建、并发或去重时先记录原有集合，按本次操作的业务主键和前后增量严格断言，避免把预置的其他记录计入新增量。不能改为宽松的范围断言。验证多次操作的调用次数时，并发、被拦截的重复调用和解锁后的再次提交须复用同一计数任务。分别断言提交中禁用、完成后解锁、下一次调用严格加一，禁止在后续调用换成空回调。失败时按 failedAssertions 逐行追溯实际值来源，核实 diagnosis。若测试观察方法有误，修复调用和观测逻辑，必须保留严格的期望值。',
  '按规格对未认证、角色错误、访问他人资源分别发起真实 HTTP 请求，检查错误码及敏感信息不泄漏。按角色完成业务状态变化、审计事件和模拟渠道调用次数核对。若要求故障组合，使用实际模拟渠道结果，复制一条结果在验证器输入中注入重复记录，不得触发第二次支付。分别断言双故障、仅修一项的两种情况及全部修复的归因与发布结果。不要在源码里填写预期的实测结果。',
  '只有声明幂等重放时，tests/load-request.json 额外提供 responseIdPath 为真实响应主键字段路径。使用真实首轮身份、数据和相同参数的重放验证，首次与重放状态码均对齐规格。压测数据不得和浏览器演示数据冲突。',
  '只输出修改文件，严格使用以下格式，每个文件一个完整块，不要 Markdown 围栏：\n<<<SUMMARY>>>\n集成摘要\n<<<END_SUMMARY>>>\n<<<FILE path="package.json">>>\n完整内容\n<<<END_FILE>>>',
].join('\n');
