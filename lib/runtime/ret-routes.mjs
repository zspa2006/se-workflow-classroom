// Live RET-001 route tests. No fixed-data responses, source imports or direct store writes.
import { createRequire } from 'node:module';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

// RET-001 §3 specifies the two meanings. The native option may use either
// "超时" (the spec) or "验货超时". Never select by position or accept a no-op.
export function reviewFilterLabels(options) {
  const find = choices => {
    const hits = options.filter(o => !o.disabled && choices.includes(o.label.trim()));
    if (hits.length !== 1) throw new Error('客服筛选缺少唯一可用的「' + choices[0] +
      '」选项。实际选项 ' + JSON.stringify(options.map(o => o.label)));
    return hits[0];
  };
  const timeout = find(['超时','验货超时']);
  const failed = find(['验货失败','验货不合格']);
  if (timeout.value === failed.value) throw new Error('验货超时和验货失败必须使用不同的筛选值');
  return { timeout:timeout.label, failed:failed.label };
}

// Report only the shape of a failed review response, never its contents.
export function filterDiagnostic(rows,id) {
  if (!Array.isArray(rows)) return '';
  const row = rows.find(item=>item?.returnId===id);
  if (!row) return '。客服筛选响应不包含本单，核对验货结果、来源和服务端筛选参数。';
  return '。客服筛选响应包含本单，' + (Object.hasOwn(row,'filterType')
    ? '检查页面筛选值与渲染时序。'
    : '但没有 filterType 字段。核对是否对服务端已筛选的结果又按缺失字段做了二次过滤。');
}

export async function verifyReturnRoutes(executor,dir,{record=false,width=1440}={}) {
  const req=createRequire(import.meta.url);
  const {chromium}=req('playwright-core');
  await mkdir(dir,{recursive:true});
  const browser=await chromium.launch();
  const viewport={width,height:width===390?844:900};
  const ctx=await browser.newContext({viewport,deviceScaleFactor:1,locale:'zh-CN',
    ...(record?{recordVideo:{dir,size:viewport}}:{})});
  const page=await ctx.newPage();
  page.setDefaultTimeout(3500);
  if(record) await page.addInitScript(()=>{
    // Browser video captures the viewport, so draw a pointer at actual mouse events.
    addEventListener('mousemove',e=>{
      let p=document.querySelector('#record-pointer');
      if(!p){
        p=document.createElement('div');
        p.id='record-pointer';p.setAttribute('aria-hidden','true');
        p.style.cssText='position:fixed;z-index:999999;width:22px;height:22px;pointer-events:none;border-radius:50%;border:3px solid #f1901b;background:#ffb62655;box-shadow:0 0 0 1px white;';
        document.body.appendChild(p);
      }
      p.style.left=(e.clientX-11)+'px';p.style.top=(e.clientY-11)+'px';
    });
  });
  const report={width,at:new Date().toISOString(),requests:[],checks:[],errors:[]};
  const check=(ok,label)=>{report.checks.push({label,ok:!!ok});if(!ok)report.errors.push(label)};
  const read=()=>page.locator('body').innerText();
  const btn=name=>page.getByRole('button',{name,exact:true});
  // Shared page shells may keep other routes' forms in hidden sections.
  // Keep strict matching among the controls the user can interact with.
  const select=page.locator('select:visible');
  const reason=page.locator('textarea:visible');
  const receipt=page.locator('input:visible');
  const snap=async name=>{
    if (record) await wait(1600);
    await page.screenshot({path:join(dir,name+'.png'),fullPage:true});
  };
  page.on('response',res=>{
    const u=new URL(res.url());
    if(u.pathname.startsWith('/v1/returns')) report.requests.push({method:res.request().method(),route:u.pathname+u.search,status:res.status()});
  });
  const name='route-check-'+width;
  const server=await executor.startServer({name,entryFile:'src/server.mjs',healthPath:'/health'});
  const go=async path=>{await page.goto(server.url+path,{waitUntil:'networkidle'});};
  const submit=async (label,tail,status)=>{
    const button=btn(label);
    await button.scrollIntoViewIfNeeded();
    if (record) {await button.hover();await wait(800);}
    // A location change can discard Chromium's response body even before
    // click() resolves. Forward the real POST exactly once and retain its
    // original response before the browser can navigate to the detail page.
    let created;
    if(tail==='/v1/returns'){
      await page.route(server.url+tail, async route=>{
        const response=await route.fetch({maxRedirects:0,maxRetries:0});
        created=await response.body();
        await route.fulfill({response,body:created});
      },{times:1});
    }
    const [body]=await Promise.all([
      page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.endsWith(tail))
        .then(async res=>{
          if (tail === '/reconcile' && res.status() !== status) {
            const data = await res.json().catch(() => null);
            const code = String(data?.error?.code ?? data?.code ?? '').slice(0,60);
            throw new Error(label+' HTTP '+res.status()+' '+code+'，实际单号 '+new URL(res.url()).pathname.split('/').at(-2)+
              '。核对首单格式、原单与独立回执 P001/E001 的关联，以及模拟渠道是否只在测试中确认成功。回执不匹配与版本冲突均可能返回 409。');
          }
          assert.equal(res.status(),status,label+' HTTP '+res.status());
          return created ? JSON.parse(created.toString('utf8')) : res.json();
        }),
      button.click()
    ]);
    await page.waitForLoadState('networkidle');await wait(150);
    return body;
  };
  let stage='/apply';
  try {
    await go('/apply');
    check(await btn('提交申请').isDisabled(),'未选原因时禁用提交');
    await snap('01-apply');
    if(record) await select.hover();
    await select.selectOption({label:'商品损坏'});
    if(record) await wait(1000);
    let original;
    if(!record){
      await page.route('**/v1/returns',route=>{
        const r=route.request();
        original=[r.headers()['idempotency-key'],r.postData()];
        return route.abort('timedout');
      },{times:1});
      await btn('提交申请').click();
      await wait(500);
      check(await btn('重试').isVisible(),'申请超时应显示重试');
    }
    const retry=await btn('重试').isVisible();
    const [sent,order]=await Promise.all([
      page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/v1/returns')),
      submit(retry?'重试':'提交申请','/v1/returns',201)
    ]);
    if(!record)check(original?.[0] && original[0]===sent.headers()['idempotency-key'] && original[1]===sent.postData(),'重试复用原幂等键和参数');
    const id=order.returnId;
    assert.ok(id);
    await page.getByText('待验货',{exact:true}).first().waitFor();
    check(new URL(page.url()).pathname==='/returns/'+id,'申请成功应跳转至 /returns/'+id);
    await snap('02-detail');
    stage='/warehouse';
    await go(stage);
    assert.ok((await read()).includes(id),'仓库未找到本单');
    await snap('03-warehouse');
    const stale=record?null:await ctx.newPage();
    if(stale)await stale.goto(server.url+stage,{waitUntil:'networkidle'});
    const inspection=await submit('不合格','/inspection',200);
    check(inspection.status==='REVIEW','不合格转人工审核');
    if(stale){
      stale.setDefaultTimeout(3200);
      const old=stale.getByRole('button',{name:'合格',exact:true});
      const [response]=await Promise.all([stale.waitForResponse(r=>r.url().endsWith('/inspection')),old.click()]);
      await wait(250);
      const warned=(await stale.locator('body').innerText()).includes('记录已更新，请刷新');
      const locked=await old.isVisible() && await old.isDisabled();
      check(response.status()===409 && warned && locked,
        '另一仓库窗口的旧版本应 409、提示记录已更新，请刷新并禁用旧操作。实测 HTTP '+response.status()+
        '，提示'+(warned?'可见':'不可见')+'，旧按钮'+(locked?'已禁用':'未保留或未禁用'));
      const refresh=stale.getByRole('button',{name:'刷新',exact:true});
      if(await refresh.isVisible()){
        await refresh.click();await wait(350);
        check((await stale.locator('body').innerText()).includes('暂无记录'),'刷新后重读列表，移除已处理记录');
      } else check(false,'版本冲突应在 /warehouse 当前可见的列表中提供可用的刷新按钮，不能只更新隐藏的首页或详情区');
      await stale.close();
    }
    stage='/review';
    await go(stage);
    check(await btn('批准').isDisabled() && await btn('拒绝').isDisabled(),'无理由禁用裁决');
    if(await select.count()){
      const labels = reviewFilterLabels(await select.locator('option').evaluateAll(options =>
        options.map(o => ({label:o.label,value:o.value,disabled:o.disabled}))));
      report.reviewFilters = labels;
      const visibleOrder = page.getByText(id, {exact:false}).filter({visible:true}).first();
      await visibleOrder.waitFor({state:'visible'});
      await select.selectOption({label:labels.timeout});
      await page.waitForFunction(order => !document.body.innerText.includes(order) &&
        /暂无记录|暂无数据|无记录|没有记录|没有符合/.test(document.body.innerText),id);
      check(!(await read()).includes(id) && !await btn('批准').isVisible(),'筛选验货超时不能包含验货不合格单');
      let hint='', latest;
      const remember = res=>{
        if (new URL(res.url()).pathname!=='/v1/returns' || res.request().method()!=='GET') return;
        latest=res;
        hint='';
        if (res.ok()) res.json().then(rows=>{
          if (latest===res) hint=filterDiagnostic(rows,id);
        }).catch(()=>{});
      };
      page.on('response',remember);
      try {
        await select.selectOption({label:labels.failed});
        await visibleOrder.waitFor({state:'visible'});
      } catch(error) {
        throw new Error('验货失败筛选后未显示对应记录'+hint+' '+error.message);
      } finally { page.off('response',remember); }
      check((await read()).includes(id) && await btn('批准').isVisible(),'筛选验货失败可查到本单');
    } else check(false,'客服可按验货失败或超时筛选');
    if(record) await reason.hover();
    await reason.fill('实物已核实，批准全额退款');
    await snap('04-review');
    const decision=await submit('批准','/decision',200);
    check(decision.status==='APPROVED',decision.status==='APPROVED'?'批准操作返回 APPROVED 快照':'批准实得 '+decision.status+'，核对跨页面事件 ID 是否重复');
    stage='/reconcile';
    await go(stage);
    await snap('05-reconcile');
    assert.ok((await read()).includes(id),'独立对账页未出现本单。批准后应由服务端启动原指令，不能依赖首页切换角色或 GET 详情触发');
    check(await btn('核实成功').isDisabled(),'空回执禁用核款');
    if(!record){
      // Use the same evidence as the positive case but a different reference.
      // Reopen the buyer page to check the persisted result, not a UI toast.
      await receipt.nth(0).fill('P999');
      await receipt.nth(1).fill('E001');
      const [rejected]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' &&
          new URL(r.url()).pathname==='/v1/returns/'+encodeURIComponent(id)+'/reconcile'),
        btn('核实成功').click(),
      ]);
      const body=await rejected.json().catch(()=>null);
      await go('/returns/'+encodeURIComponent(id));
      const pending=await read();
      const held=rejected.status()<500 && body?.status!=='REFUNDED' &&
        pending.includes('退款核对中') && !pending.includes('退款成功');
      check(held,'M4 错误流水 P999 配 E001 必须保持退款核对中。模拟渠道应独立保存本单及实付金额对应的 P001，不得将用户提交的流水直接写成渠道成功回执。');
      await go(stage);
      if(!held) throw new Error('错误流水核款后未保持挂起，不能继续核销');
    }
    if(record) await receipt.nth(0).hover();
    await receipt.nth(0).fill('P001');
    if(record){await wait(650);await receipt.nth(1).hover();}
    await receipt.nth(1).fill('E001');
    await snap('06-proof');
    const done=await submit('核实成功','/reconcile',200);
    check(done.status==='REFUNDED','提交回执核实成功');
    stage='/returns/'+id;
    await go(stage);
    const final=await read();
    check(final.includes('129.00 元') && final.includes('退款成功') && final.includes('无需操作'),'买家重读退款成功、129.00 元、无需操作');
    await snap('07-refunded');
    if(record) await wait(2500);
  } catch (error) {
    report.errors.push(stage+' '+error.message.slice(0,300));
    await snap('failure').catch(()=>{});
  } finally {
    await ctx.close();await browser.close();await executor.stopServer(name);
    report.passed=!report.errors.length;
    await writeFile(join(dir,'routes.json'),JSON.stringify(report,null,2));
  }
  return report;
}
