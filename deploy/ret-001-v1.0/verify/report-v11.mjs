const esc=s=>String(s??'—').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const facts={
  'AC-01':x=>x.parallel+' 次并发，'+x.applications+' 张单，'+x.initialEvents+' 条初始事件',
  'AC-02':x=>'同键异参、换键重复均为 '+x.http[0]+'，跨买家 '+x.http[2]+'，响应无详情',
  'AC-03':x=>x.boundary+' 整通过，多 1 毫秒拒绝',
  'AC-04':x=>x.reasons.join('、')+'。共 '+x.refunds+' 笔退款',
  'AC-05':x=>'重放仍为 v'+x.duplicateVersion+'，过期写入 '+x.stale+'，迟到后保持 '+x.late,
  'AC-06':x=>x.timeoutDays+' 天转人工，批准和拒绝的空白理由均为 '+x.emptyReasons[0],
  'AC-07':x=>'提交 '+x.refund+' 次，查原指令 '+x.lookup+' 次，成功恢复',
  'AC-08':x=>'等待 '+x.delays.map(n=>n/1000).join('、')+' 秒，提交 '+x.submissions+' 次后挂起，核实后完成',
  'AC-09':x=>'Chrome '+x.chrome+'，'+x.matches+'/10 张基准图逐像素一致',
  'AC-10':x=>'连点产生 '+x.duplicateClicks+' 次申请，重试复用原键，冲突后可刷新',
  'AC-11':x=>x.paid.length+' 笔 '+x.paid[0].amountFen+' 分退款，两端均显示 '+x.display,
  'AC-12':x=>'分别归入 '+x[0].tickets.join('、')+'，各修一项仍阻断，两项恢复后放行',
};
export function report(data){
  const ok=data.verdict==='可发布';
  const m=data.performance;
  const passed=data.cases.filter(x=>x.pass).length;
  const rows=data.cases.map(c=>'<tr><td>'+c.id+'<br><small>'+c.module+'</small></td><td>'+esc(c.expected)+'</td><td>'+
    esc(c.actual?facts[c.id](c.actual):'未完成')+'</td><td class="'+(c.pass?'good':'')+'">'+(c.pass?'通过':'待查')+'</td></tr>').join('');
  const load=m?'用 '+m.clients+' 个独立买家账号持续 '+m.durationMs/60000+' 分钟，每个账号在首次创建后重放同一申请。'+
    m.requests.toLocaleString('en-US')+' 次响应均为 201，复算得到 '+m.audit.uniqueIds+' 个独立单号，P95 为 '+m.observedP95Ms+
    ' 毫秒，目标不超过 '+m.p95Ms+' 毫秒。':'尚未完成新版本压测复核。';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>RET-001 v1.1 验收报告</title><style>
  *{box-sizing:border-box}body{background:#f5f7fa;color:#172033;font:15px/1.65 Microsoft YaHei,sans-serif;margin:0}
  main{width:min(1050px,100% - 32px);margin:32px auto}header,section{background:white;border:1px solid #dce2ea;border-radius:12px;padding:24px;margin-bottom:18px}
  h1,h2,p{margin:0 0 14px}h1{font-size:26px}h2{font-size:19px}small,footer{color:#526175}b,.good{color:#087443;font-weight:700}
  header{border-top:5px solid ${ok?'#087443':'#d88300'}}a{color:#185adb;text-underline-offset:4px}nav{display:flex;flex-wrap:wrap;gap:20px}
  table{width:100%;border-collapse:collapse}th,td{padding:12px 8px;border-bottom:1px solid #dce2ea;text-align:left;vertical-align:top}
  th:first-child{width:86px}th:last-child{width:65px}td:nth-child(2){width:48%}td:first-child,td:last-child{white-space:nowrap}
  @media(max-width:700px){header,section{padding:16px}thead{display:none}tr{display:grid;grid-template-columns:1fr auto;border-bottom:1px solid #dce2ea;padding:12px 0}td,td:nth-child(2){display:block;width:100%;border:none;padding:4px;grid-column:1/-1}td:first-child{grid-column:1}td:last-child{grid-row:1;grid-column:2}td br{display:none}small{margin-left:10px}}
  </style></head><body><main><header><small>RET-001　/　v1.1　/　本地模拟渠道</small>
  <h1>电商退货与退款验收报告</h1>
  <h2>${ok?'<b>通过</b>':data.finished?'未通过':'验收中'}　${passed} / 12 项</h2>
  <p>${esc(data.issues.join('。'))}</p>
  <nav><a href="http://127.0.0.1:8811/">打开演示</a><a href="index.html">双视口截图</a><a href="release.json">查看原始报告</a></nav></header>
  <section><h2>性能与回归</h2><p>${esc(load)}</p>
  <p>${data.createLoad?'独立创建压测共 '+data.createLoad.count+' 次，P95 为 '+data.createLoad.p95Ms+' 毫秒。':''}</p>
  工作台测试 ${esc(data.workbench)} 项，退货回归 ${esc(data.regression)} 项，接口补充检查 ${esc(data.contract)} 项。</section>
  <section><h2>逐项验收</h2><table><thead><tr><th>编号</th><th>预期</th><th>实际</th><th>结果</th></tr></thead><tbody>${rows}</tbody></table></section>
  <footer>${esc(data.runId)}　${esc(data.finished)}<br>仅覆盖课堂本地部署与模拟渠道，不涉及真实划款或线上环境。</footer>
  </main></body></html>`;
}
