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

// Scenario hints belong only to the specification that declares these roles and routes.
const returnScenario = {
  "architect": "涉及多角色的规格请在契约中明确冻结一个跨模块可运行的演示数据方案：桌面端同一单号依次调用所有声明的 HTTP 写接口，须能经过人工复核、对账，最终渠道核款成功；窄屏只读同一记录。浏览器和压测使用独立的真实模拟数据。精确约定所有模块导出函数签名、身份头、字段、错误对象、共享 Map 名及可控时间注入方式，各自独立测试不依赖未交付模块。",
  "frontend": "保留规格指定的各独立路由和固定样式。若规定禁用导航，在根路径 / 单独提供验收演示入口，复用同一批组件和真实服务，支持同页跨角色连续操作，不在各业务页面加导航。为浏览器提供同一单号先验货失败、再裁决批准、渠道挂起、核实成功的路径，明确可填写的演示回执。根页面要能直接输入单号查询已有记录。",
  "integration": "在多角色工作流中，按契约给演示订单配置模拟渠道脚本，必须由应用真实处理所有中间状态。桌面浏览器计划对同一单号走过全部已声明 API，写后等待页面重新渲染再继续；窄屏按单号查询，并触发全部声明的 GET 路由，禁止再次写入。多路由前端需要服务器对每个指定页面路径返回入口 HTML。"
};

export function hasReturnBaseline(spec) {
  return /^#\s+RET-001\b[^\n]*v1\.1\b/im.test(spec) && spec.includes('基准图') && spec.includes('R001');
}

// The contract, acceptance script and channel use the same first return ID.
// Only normalize an unambiguous numeric ID template in the M1 allocator.
// Never rewrite contracts, tests, snapshots or runtime response bodies.
export function alignReturnIdWidth(file, contracts) {
  if (!/^src\/modules\/m1\/[\w/-]+\.m?js$/.test(file.path)) return file.content;
  const ids = new Set(contracts.flatMap(f => Array.from(f.content.matchAll(/\breturnId\s*:\s*['"]R(0+1)['"]/g), m => m[1])));
  if (ids.size !== 1 || !ids.has('001')) return file.content;
  const allocator = /^(?:export\s+)?function\s+(?:next|new|generate)ReturnId\s*\([^)]*\)\s*\{[^]*?^\}/gm;
  const matches = [...file.content.matchAll(allocator)];
  if (matches.length !== 1) return file.content;
  const [block] = matches[0];
  const declaration = /^([ \t]*(?:(?:const|let)\s+(?:id|returnId)\s*=\s*|return\s+)`R\$\{String\(\w+\)\.padStart\()([1-9])(,\s*['"]0['"]\)\}`;?[ \t]*)$/gm;
  const entries = [...block.matchAll(declaration)];
  if (entries.length !== 1) return file.content;
  const width = [...ids][0].length;
  const index = matches[0].index + entries[0].index + entries[0][1].length;
  return file.content.slice(0,index) + width + file.content.slice(index+1);
}

// Measurements of the ten approved reference views. No reference implementation
// is read by the generator. The five pages use the same API as the live UI.
const layoutNotes = [
  '先按内容分组写 DOM，再统一写一套 CSS。主区、卡片均为单列 flex 容器，只用 gap:16px 管理相邻组距。卡片直接子项分四类：无状态的申请标题只有 26px；有状态的首行由 26px 标题和 30px 状态标签撑开；金额字段整行 32px；普通字段行 22px。单列表单组、动作按钮组各自内部 gap:8px。标题和段落默认 margin 清零，普通字段标签与值之间 gap:0。表单组直接子项为 label 和原生控件。不要给所有标题统一设 min-height:30px。',
  '每次展示仓库、客服或对账列表时，请求的 loading 锁在渲染前释放，写入锁另设。首次渲染和每次 input 后均重算必填控件的 disabled，不能把加载时按钮恰好被禁用当成校验成功。客服裁决必填理由，对账须同时填写两个非空值。写后刷新使用已处理记录的真实编号，等待重读成功再更新可见状态。',
  '仓库队列加载完毕，合格与不合格必须真实可点击。渲染前结束加载状态或在 finally 同步更新 DOM 控件，不能只改 pending 变量。加载锁和提交锁分开，避免提交成功后被旧锁阻止刷新。客服及对账操作要保留必填校验。不同窗口用各自看到的版本提交，只有收到 409 后主动刷新才能取得新版本。',
  '卡片四边等量内边距，桌面24px、手机16px。字段行用 flex 横排、align-items:center，高度随内容撑开，不固定22px。标签 flex:0 0 88px，值和金额 flex:1 1 auto;min-width:0，不能用100%基宽把金额挤到下一行。空提示用 :empty 隐藏，有消息时再显示。卡片直接子项 margin:0，字段包裹层与首个表单组之间仍须16px。各表单 label 颜色 #526175，启用或禁用的主操作和危险按钮文字均为 #fff。',
  '/apply 只用一张订单信息卡，内部五项依次为卡标题、订单行、实付金额、带标签的原因下拉组、提交按钮组。退货原因仅为下拉组上方的标签，不允许再显示一行只读原因或占位破折号，不能另开表单卡。根页也必须能在买家身份直接选择原因、提交申请并回填真实单号。',
  '顶栏高56，纯白无底线或阴影。正常状态下 /warehouse 只显示合格与不合格，/review 只显示批准与拒绝，/reconcile 只显示核实成功。三个员工列表页的刷新按钮仅在 409 时出现且能点击，冲突时不能一起禁用刷新，重读完成后恢复正常按钮。买家详情页常驻刷新。不要将首页演示控件放入独立业务页。',
  '列表加载函数先声明再调用，初次加载、筛选和刷新共享同一函数。冲突时卡片进入只读，直到主动刷新重读成功。输入事件和 finally 不得提前恢复旧按钮。提交、刷新及重试都要防连点。独立详情页买家只读，不展示其他角色的写入按钮。',
  '详情页标题在同一普通块元素内依次追加两个相邻文本节点，前者为“退货单号 ”（末尾含半角空格），后者为接口返回的真实单号，保持锁定基准的中英文排版。88px 仅用于横排字段名，纵向表单的标签不可继承该 flex-basis，设 flex:none、行高22、控件间距8。',
  '页面路由与鉴权角色必须分开。直接读取 location.pathname 判断 /apply、/returns/{id}、/warehouse、/review、/reconcile，另从路径推导角色，仅用于身份和标签。买家身份无法区分申请页、详情页与首页。禁止用角色值与路径比较。每个路径首次打开就要渲染对应业务内容。',
  '首次开发必须一次返回四个完整文件，缺少 app.js 或任意一项均无法测试。public/app.js 是独立浏览器模块，零 import，只通过 fetch 与后端交互。不能导入 /src、../src 或共享契约文件。直接进入 /apply 时，使用规格的订单行快照 L001、12900分，必须立即可选择原因。各业务页依据路径自动设置正确的演示身份。禁止将独立业务页面的角色切换等额外控件渲染出来。',
  '建议根页面的独立演示区实现申请、查询单号及刷新角色队列，两种查询各有常驻可点击按钮，提供清晰稳定的选择器。每步点击后用可见元素显示刚处理的单号及中文状态。指定演示单能从买家提交、验货不合格、客服批准、转对账、输入 P001 和 E001 到退款成功。禁止写死服务端返回的单号、状态或成功提示。创建后必须再读详情获得最新version，不要用POST创建返回的版本继续验货。',
  '静态五页各自独立，仅根路径允许额外角色与查询控件。根页面独立操作区应支持同页查询列表(GET集合)和查询单号(GET详情)，以及正常原因选择、申请、验货不合格、裁决批准、对账，写后查询最新状态与版本。仅 /apply 申请成功才跳转详情，演示根路径不要离开。不要在初始加载查询尚不存在的退货记录。保持所有演示功能真实可操作。',
  '仅用 1 份共享样式。不得在 gap:16 的卡片里为按钮组再加 margin-top，也不要留空元素占位。隐藏控件和空提示不要参与排版。页标题“申请退货”字号24px、行高32px。卡片内“订单信息”字号18px、行高26px、字重700，整行容器高度26px，不能沿用带状态标签的30px首行。所有金额统一24/32 700。脱敏引用 E001 已是可显示值，不要再次脱敏。表单每个输入框必须有可见文字标签，不能用placeholder替代。独立申请页直接使用规格订单夹具，不得为了初始化查询尚未产生的退货单。业务时间一律按UTC毫秒。',
  '自检只调用真实导出纯函数验证业务行为，不读取源文件和 DOM 字符串，不依赖注释或 ID 拼写。布局、真实点击、遮挡和浏览器端 API 请求由工作台独立验证。返修时仅输出实际需要更改的文件，保留已通过的测试原文、页面结构和行为，不添加与本轮故障无关的测试。仅有颜色、间距、字体、边框的差异时只需返回修改后的 styles.css。用 flex 或 grid 按设计约束布局，禁止按截图定位或覆盖原图。',
  '第4节已锁定Windows基准，五个业务页面按路径自动使用正确的演示身份，只显示对应角色文字。任何演示辅助控件仅在 / 出现；隐藏区确保 [hidden] 优先于 flex 和 grid。根路径另有可见查询按钮、角色切换、退货申请，可无需导航完成全流程。',
  '视觉夹具按规格固定 GET 详情为对象，GET 列表为直接数组。reason 为商品损坏、evidenceRef 为 E001，updatedAt 为毫秒。独立业务页不依赖非规格的初始化请求。演示申请订单 L001，金额12900分。禁止在页面硬编码已完成状态或用整图代替页面。',
  '锁定图实测：全局微软雅黑14/22 400，表单按钮继承字体颜色字号行高。右上角色、控件文字#172033，标签和时间值#526175。select保留系统箭头。每个普通字段行标签88和值列之间无间隙，垂直居中。长文本可换行，金额行高32，金额与元中间一个半角空格。无多余提示或占位文案。每一组表单标签纵排在控件上方，二者间隔8，组间16。按钮组顶距16，包括刷新都用主色，危险按钮用红色，按钮400字重。textarea不可缩放。',
  '详情与工作台卡片首行两端对齐垂直居中，高30。左侧18/26 700：详情为“退货单号 R001”，工作台仅“R001”，右状态14/22 400。客服页标题与卡片之间另放满宽筛选下拉，默认“全部”，不加标签，前后各16。每单独立卡片，外部无卡片。仅申请页有订单信息标题。各卡内容项垂直间距16，不叠加默认margin。',
  '位置用于校核，不得绝对定位：390宽标题y72，卡片左16顶120（客服顶180），内容左33，值左121。申请页下拉顶295、按钮顶355，详情刷新顶307，仓库首按钮顶345，客服裁决理由文本框顶435、按钮顶539，对账首输入框顶375、按钮顶525。1440宽标题y80，卡片左240顶128（客服顶188），内容左265值左353。',
].join('\n');

// The GET collection is a staff queue. Buyers can look up their own order
// but must never be granted staff access to make a browser plan pass.
const returnBrowserProtocol = [
  '首页两个查询按钮明确命名“查询列表”“查询单号”。桌面 capture 后、验货前先切仓库，点击查询列表并在真实队列 expect 待验货，再查询同一单号的详情。两种视口各自实际触发 GET /v1/returns 及 GET /v1/returns/{id}。/review 筛选项使用“验货失败”“验货超时”，空结果显示“暂无记录”。',
  '根页 / 的演示区为真实操作和 tests/browser-flow.json 共用同一约定，其他五页不要增加任何控件。角色切换为常驻 select，仓库与买家可随时切换。队列与详情是两种独立查询。每次切换先清除过期结果。查询按钮必须可见且在就绪后可用。',
  '窄屏流程严格先查队列再查详情。先 set 角色为仓库，再 click 查询列表，必须真的 GET /v1/returns?status=WAIT_INSPECTION 并等响应后在可见队列显示并 expect「暂无记录」（本单已退款）。再 set 角色为买家，set 可编辑单号框为 {{id}}，click 查询单号，GET /v1/returns/{id} 后在真实详情 expect「退款成功」和「129.00 元」。不要以买家查员工队列，不要在最终详情后再切换列表。窄屏全程只读，不能省略两个 GET 中的任何一个。',
  '桌面申请后把返回的纯 returnId 写入根页可见单号输入框，等详情为待验货后在此 input capture，禁止 capture 含“退货单号 ”的标题。仓库不合格、客服批准、对账核款后，分别等待服务端写入和重读的最新中文状态。队列移除该单时，根页保留可见的本次处理结果，不能用已消失的队列行做断言。',
  '给裁决理由、流水号、证据引用各自唯一且稳定的 id 或 data-field。在不同父元素下的两个输入框不能用 nth-of-type(2)。验货失败与超时筛选值要与服务端一致。刷新冲突前始终禁用旧操作。状态通过响应获取，不能预填断言结果。',
].join('\n');

const scenarioProtocol = [
  '订单记录按不可变快照处理。裁决、验货、退款模块可能替换 Map 中的对象，每次调用后按 returnId 从 store 重新读取，不能继续修改旧引用。批准的返回值保留 APPROVED，等待自动退款流程真正完成再响应。读接口只读，不能触发退款。演示渠道未确认转 RECONCILE，核款只认该笔独立渠道记录的 P001 和 E001。',
  '同一业务由首页和第 3 节五个独立页面分别实测。申请网络超时保留幂等键、锁定参数并提供重试，成功更新浏览器详情地址。跨页、角色或多窗口发出的不同事件必须有独立 ID，不能依赖页面内重置的计数器。遇到 409 时提示、禁用旧操作并提供刷新重读。客服两类筛选都应真正过滤。',
  '批准操作返回该次迁移的 APPROVED 快照，服务端依照 M4 自动发起唯一退款指令。首页和独立页面的写后重读反映渠道处理后的真实状态。对账列表应可独立打开，不得依赖首页、角色切换或 GET 详情才提交指令。集成测试需要真实调用核款接口，验证核实前挂起、核实后退款成功且没有新指令。',
  '共享契约按最少必要字段。限制篇幅，所有文件仅保留最少注释。创建订单后先返回CHECKING快照，联调服务在首次读详情时应能取得异步资格判定后的最新版本。事件去重优先版本校验。只有真实触达审批/对账模块才发起模拟渠道调用。推荐各模块采用依赖注入，同一store，测试自行构造最小数据，不导入其他未交付模块。',
  '保持最小实现。共享文件只需常量、枚举、注入时钟、存储工厂及签名约定。各角色头必须是合法 ASCII。所有模块保持共享契约中约定的数据类型。M5 负责前端，列表查询的读取模型在服务端集成层实现。',
  '开发时逐一核对契约的真实导出名称，禁止导入不存在的符号。不要让单测真实等待重试时钟。测试去重须让不重复的事件使用不同eventId，检查version冲突时也必须换新eventId。',
  '请保持契约简练，不要过度设计。统一约定GET列表为直接数组、详情为对象，evidenceRef 为脱敏后引用，reason为中文原因，筛选类型单独字段。身份头及各角色枚举、用户编号全程一致。',
  '首次申请 POST 必须创建真实新单。无预存退货与退款。演示订单行L001初始可申请，生成首张R001，资格通过；验货FAIL进入争议、人工APPROVE进入退款、模拟渠道未知使其挂起，渠道稍后提供可查的真实成功回执P001、证据E001，最后对账。禁止绕过业务模块或跳过任一写接口。普通测试与压测的订单行独立。',
].join('\n');

// Freeze the payment simulator boundary alongside shared.mjs for every RET v1.1 worker.
export const refundProtocol = [
  'M4 模拟支付统一使用 createChannel({verdicts})。verdicts 按 returnId 索引，每项为 {sequence:[提交结果],lookup:查询结果}，演示单另有独立后续核款回执。测试、集成与实现使用同一层级。渠道提供 refund(returnId,amountFen)、lookup(returnId)，返回 {state,providerRef}，查询不计提交次数。区分支付渠道和推进退货状态的业务函数。',
  '每次状态迁移 version 加一：APPROVED(v) → REFUNDING(v+1) → REFUNDED 或 RECONCILE(v+2)。提交超时先查，明确成功则完成，未知才挂起。仅临时未受理按2秒、4秒重试同一指令。重试不迁移不增版。重复事件先去重，新事件用最新版本；过期版本409不推进，禁止把错误响应当状态快照，重复请求后重读存储验证仅一笔退款。',
].join('\n');

export function refundFeedback(files) {
  const code = files.map(f => f.content).join('\n');
  const nested = /function\s+createChannel\s*\(\s*\{\s*verdicts\b/.test(code);
  if (!nested) return '';
  const mismatch = files.find(f=>/\bcreateChannel\s*\(\s*\{\s*(?:\[[^\]\n]+\]|['"]?R\d+['"]?)\s*:/.test(f.content));
  return mismatch ? mismatch.path + ' 调用 createChannel 直接传入单号映射，函数解构的是 {verdicts}，导致脚本为空并返回 UNKNOWN。请包一层 verdicts，保留所有原断言。' : '';
}

const receiptRule = '约定独立的模拟渠道回执查询。演示单提交真实指令后，首次结果及自动查询均为未知，进入 RECONCILE。后续人工核款从渠道独立取得原单成功回执，逐一匹配原单号、实付分、唯一流水和证据引用。演示首单 P001 和 E001，其他单各自唯一。不得从用户输入生成回执。P999 加 E001 被拒后仍挂起且不消耗版本，随后正确回执可成功，不得重新发起退款。其他渠道场景按注入结果处理。';
const returnModules = {
  M1: '对齐契约首单 R001，序号从 1 开始，数字部分最少三位，不能生成 R0001。自检应核对首单编号。冻结首次创建的 CHECKING 快照。并发同键同参重放原始 201 快照，不随订单后续状态变化。断言申请、幂等记录、待发事件的增量各为一。',
  M2: '严格使用注入时钟。比较申请时间与签收时间的毫秒差，恰满168小时与超出1毫秒分别测试。资格判定后读取新版本。',
  M3: '验货失败与超时进入 REVIEW 时记录不同的来源供客服筛选。先检查事件重放，再校验版本。不同事件用独立 eventId。裁决返回不可变快照，批准后由服务端主动调用退款。',
  M4: receiptRule + '\n' + refundProtocol,
  M6: '验证逻辑保持为独立纯函数。AC-12 分别记录重复退款和按钮遮挡两项缺陷，逐项修复、复验，只有全量回归和全部证据都通过方能发布。区分累计缺陷历史和仍未解决的缺陷。自检用例从真实输入重新计算，初始两项未解决、修一项余一项、两项复验均过才清零，不得在复验中重复注入已修复的故障。',
};

export function scenarioRule(spec, role, moduleId) {
  if (!hasReturnBaseline(spec)) return '';
  if (role === 'backend' || role === 'verification') {
    return Object.hasOwn(returnModules,moduleId) ? returnModules[moduleId] + '\n' : '';
  }
  if (!Object.hasOwn(returnScenario,role)) return '';
  return [returnScenario[role], ['architect','integration'].includes(role) ? refundProtocol : '',scenarioProtocol,role!=='architect'?layoutNotes:'',
    role==='integration'||role==='frontend'?'核对客服筛选的真实列表返回字段。若接口已按来源过滤，前端直接显示该结果，不能再拿返回中没有的 filterType 等字段过滤。写入后必须重读；若旧角色已无详情读取权限，重读该角色的待办列表，再由有权限的角色获取新状态。不得放宽权限或伪造状态。':'',
    role==='architect'||role==='integration'?receiptRule:'',
    role==='integration'?'核对实际首单编号与模拟渠道关联条件。不能假设字符串必为 R001，按真实单号与原订单行关联。若测试调用 channel.settle 等模拟成功回执，独立启动的服务也要在自动查询未知后按同一独立渠道脚本产生回执。区分回执不匹配与版本冲突两类 409，检查响应错误码。':'',
    role==='integration'?'各测试独立初始化存储及演示订单行，监听完成后再发请求。用 t.after 注册关闭服务的回调，禁止在注册清理时就调用 close。':'',
    role==='frontend'||role==='integration'?returnBrowserProtocol:'',
    role==='integration'?'验收测试与服务共用订单初始化函数，注入独立存储时显式初始化。AC-01 的 20 个同键响应都必须为 HTTP 201、正文与第一次相同。以真实订单、幂等记录和待发事件的增量各为 1 来判断唯一创建，不能按 201 次数统计。AC-02 同参重放也断言 201。':'',
    role==='integration'?'独立业务页验收会在首次申请时模拟超时并用原参数重试，两个仓库窗口竞争要实测 409 与刷新，批准后可直接打开对账，P999 加 E001 拒绝后仍需接受正确 P001 加 E001。核对真实身份头、订单行、签收时间、时钟和 tests/load-request.json 的 {{client}} 展开值（1 至 20），预置对应的二十条独立可退订单行和买家，不预建退货。每个首次及同键重放都应返回同一初始 201 快照。':'',
    role==='integration'?'静态资源若是 Buffer 必须按原始字节和匹配的 MIME 发送，不用 JSON.stringify 处理。GET 查询没有正文，不能对其做 POST 的 JSON 必填校验。详情与列表两种视口都必须主动查询并显示真实单号、中文状态和实付金额。':'',
    role==='integration'?'模拟渠道回执来自独立数据源，按原单号和实付金额关联已存在的唯一 P001 流水及 E001 证据。对账接口只读核验，不得用用户提交的流水或金额写出成功回执；流水不匹配时仍为 RECONCILE，重读后凭正确回执才可核实成功。':'',
    role==='integration'?'逐步核对模拟渠道的提交、首次查询和人工核款。首查仍未知才能进入对账队列，稍后查询核验真实单号、金额与回执。各集成测试的独立存储必须先准备有效订单行，若注入空 store 不会自动获得演示数据。按同一订单验证所有状态转换，禁止用写死的业务结果代替查询。':'',
    role==='integration'?'真实服务初始只准备签收未满168小时的可退订单行，不能预先创建占用该订单行的退货记录。截图夹具由独立环境提供。浏览器流程首次申请必须新建成功。处理完成后旧角色的待办列表会移除本单，先等写入及重读完成，再切换到下一角色队列或按单号查询，在有权读取的页面断言新状态。裁决批准先返回 APPROVED 快照，后端主动推进退款，不依赖用户打开详情。':'',
    role==='integration'?'先确认完整前端源码、路由方法、fetch请求和服务端的签名完全匹配。保留已通过逐像素验证的页面与CSS，优先调整服务器适配。ready用初始即可点击的查询按钮，不能是初始禁用的提交按钮或form:enabled。单号只capture创建后的纯编号，不含标签。手机查询同一单号后务必触发详情和列表两个GET。浏览器计划每次异步操作后应等待已出现的新状态。不要用伪选择器或非原生CSS。压测POST使用20套独立业务主键和幂等键，初次和重放都必须201。':'',
  ].join('\n');
}
