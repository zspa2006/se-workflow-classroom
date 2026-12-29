// RET-001 §4. This isolated, read-only rendering test never supplies responses to
// the real HTTP, business-flow, occlusion, or load suites.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { release, version } from 'node:os';
import assert from 'node:assert/strict';

const digest = data => createHash('sha256').update(data).digest('hex');
const states = { apply:null, returns:'REFUNDED', warehouse:'WAIT_INSPECTION', review:'REVIEW', reconcile:'RECONCILE' };
const resources = { '/styles.css':'text/css', '/app.js':'text/javascript', '/index.html':'text/html' };
const origin = 'http://127.0.0.1:47999';

export function routeFeedback(pages) {
  const pending = pages.filter(p => p.problems.includes('未就绪'));
  if (!pending.length) return '';
  const paths = [...new Set(pending.map(p => p.path))];
  return '页面未就绪 ' + paths.join('、') + '。先修复加载和路由，再调整样式。检查 public/app.js 是否误将身份与路径比较，' +
    '例如 routeRole() 返回 buyer 时，不能用该值判断 /apply。用 pathname 区分首页、申请、动态详情及各列表，独立解析鉴权角色。' +
    '每页直接加载必须显示真实订单或退货记录，不能依赖从首页进入。\n';
}

export function layoutFeedback(page) {
  if (page.problems.length || !page.pixels || !page.bounds) return '';
  const [x1,y1,x2,y2] = page.bounds;
  if (x1===0 && y1===55 && y2===55 && x2===page.size?.[0]-1) {
    return '差异仅在高 56px 顶栏的最后一行。检查多余的 border-bottom、阴影或伪元素；基准顶栏纯白无分隔线。';
  }
  const empty = page.emptyGaps?.find(item => Math.abs(item.y - y1) <= item.gap * 2 && y2 >= item.y);
  if (empty) {
    return '检测到空元素 ' + empty.selector + ' 在 y=' + empty.y + ' 仍占据 ' + empty.gap +
      'px 的行间距。若为提示区，用 ' + empty.selector + ':empty { display:none } 消除空白，保留有内容时的提示。仅改相关样式。';
  }
  if (page.hint) return '';
  if (page.path.startsWith('/returns/') && y2 < 200 && x2-x1 < 20) {
    return '详情标题只在局部字形有差异。保持同一标题容器，按顺序追加“退货单号 ”和真实编号两个文本节点。';
  }
  return '';
}

// Use actual visible controls, including buttons with nested text spans.
// Only report differences. The full pixel comparison remains authoritative.
export function initialStateFeedback(path, buttons, reference, items) {
  if (path === '/reconcile' && buttons.some(b=>b.label==='核实成功' && b.disabled===false)) {
    return '初始流水号和回执引用为空，核实成功却已启用。以两个输入框的实际非空值、提交中状态与冲突状态共同计算 disabled，初始化和每次输入均同步。';
  }
  if (path === '/warehouse') {
    const locked = buttons.filter(b => b.disabled && ['合格','不合格'].includes(b.label));
    if (locked.length) return '仓库已载入待验货单，但“' + locked.map(b=>b.label).join('”“') +
      '”仍处于禁用状态。检查是否在 pending=true 时渲染后仅重置变量。请求成功后同步更新实际控件，保留提交中与 409 冲突后的禁用保护，不能只改透明度。';
  }
  if (path === '/apply') {
    const dy = label => {
      const a = items.find(v=>v[0]===label), b = reference.find(v=>v[0]===label);
      return a && b ? a[2]-b[2] : null;
    };
    if (dy('订单信息')===2 && dy('订单行')===4 && dy('退货原因')===4) {
      return '订单信息下移 2px，后续字段下移 4px。检查仅申请页的标题外层是否沿用带状态标签的 30px 最小行高，改为 26px，保持其他页标题与表单间距不变。';
    }
  }
  return '';
}

export function extraButtonFeedback(reference, buttons, path) {
  const expected = reference.map(row => row[0]);
  const extra = [];
  for (const {label, x, y} of buttons) {
    const index = expected.indexOf(label);
    if (index !== -1) expected.splice(index, 1);
    else {
      const conflict = label === '刷新' && ['/warehouse','/review','/reconcile'].includes(path);
      extra.push('基准初始视图中多出按钮“' + label + '”(' + x + ',' + y + ')' +
        (conflict ? '。该工作台仅在版本冲突时显示可点击的刷新按钮，锁住过期操作；刷新成功恢复交互。保留买家详情页的常驻刷新。' : ''));
    }
  }
  return extra.join('；');
}

// Locate the first vertically displaced control and measure the boundary
// between it and the preceding visible block. Offsets below it are often
// inherited, so do not ask the worker to change every following element.
function firstGap(reference, items, gaps) {
  const remaining = items.slice();
  for (const [label,,targetY] of reference) {
    const i = remaining.findIndex(item => item[0] === label);
    if (i < 0) return;
    const [[,,actualY]] = remaining.splice(i,1);
    if (actualY === targetY) continue;
    const pair = gaps.find(g => g.label === label && g.y === actualY);
    if (!pair) return;
    const targetGap = pair.gap + targetY - actualY;
    if (![8,16].includes(targetGap) || pair.gap < 0) return;
    return {...pair, targetGap};
  }
}

export function spacingFeedback(reference, items, gaps) {
  const pair = firstGap(reference, items, gaps);
  if (!pair) return '';
  const {label,targetGap} = pair;
  return '首个纵向偏差在“' + label + '”之前。实测相邻块 ' + pair.selector +
      ' 净间距 ' + pair.gap + 'px，目标 ' + targetGap + 'px。优先只改这两个相邻块之间的间距，' +
      '不要改卡头或后续每行。保持其他已对齐页面。';
}

// Give a text model actionable diagnostics instead of an opaque pixel count.
// Coordinates below are measurements only. Verdicts always use the original PNGs.
export function explain(reference, items) {
  const observed = items.slice();
  const mismatch=[];
  const units=['x','y','宽','高','字号','字重','色'];
  for(const [label,...target] of reference) {
    const match=observed.find(it=>it[0]===label);
    if(!match) {
      mismatch.push('缺 '+label);
      continue;
    }
    const diff=[];
    for (let i=0;i<target.length;i++) {
      if(match[i+1]===target[i])continue;
      if([2,3].includes(i) && !['批准','拒绝','合格','不合格','提交申请','刷新','核实成功','INPUT','TEXTAREA','请选择原因','全部'].includes(label))continue;
      diff.push(units[i]+match[i+1]+'→'+target[i]);
    }
    if(diff.length)mismatch.push(label+' '+diff.join(' '));
    observed.splice(observed.indexOf(match),1);
  }
  // A second label or a placeholder has no matching target. Ignoring it
  // would make all following offsets look like unrelated CSS failures.
  for (const [label,x,y] of observed.slice(0,8)) {
    if (!label || /^[A-Z]+$/.test(label)) continue;
    const duplicate = reference.some(item => item[0] === label);
    mismatch.push((duplicate ? '重复' : '额外') + '可见内容“' + String(label).slice(0,36) + '”(' + x + ',' + y + ')');
    if (duplicate && label === '退货原因' && reference.some(item => item[0] === '申请退货')) {
      mismatch.push('申请页“退货原因”只显示一次。保留下拉框上方的表单标签，移除独立的只读原因占位行，所有元素在同一张订单信息卡中。不要用负间距抵消多余行。');
    }
  }
  return mismatch.join('；');
}

function compare(PNG, actual, reference) {
  const a = PNG.sync.read(actual), b = PNG.sync.read(reference);
  let pixels=0, minX=b.width, minY=b.height, maxX=-1, maxY=-1;
  for (let y=0;y<Math.max(a.height,b.height);y++) for(let x=0;x<Math.max(a.width,b.width);x++) {
    if (x<a.width && x<b.width && y<a.height && y<b.height &&
      a.data.readUInt32LE((y*a.width+x)*4)===b.data.readUInt32LE((y*b.width+x)*4)) continue;
    pixels++;
    minX=Math.min(minX,x); maxX=Math.max(maxX,x);
    minY=Math.min(minY,y); maxY=Math.max(maxY,y);
  }
  return { pixels, bounds:pixels ? [minX,minY,maxX,maxY] : null, size:[a.width,a.height] };
}

export async function verifyReturnScreens(executor, output, server='') {
  const req=createRequire(import.meta.url);
  const {chromium}=req('playwright-core'), {PNG}=req('pngjs');
  const baseline=fileURLToPath(new URL('../../spec/cases/ret-001/baseline-v11/',import.meta.url));
  const approved=JSON.parse(await readFile(join(baseline,'approved.json'),'utf8'));
  const measurements=JSON.parse(await readFile(join(baseline,'measurements.json'),'utf8'));
  const files={};
  for (const key of Object.keys(resources)) files[key]=await executor.readFileSafe('public'+key);
  await mkdir(output,{recursive:true});
  // Partial tile invalidation at y=128 can change antialiased border pixels
  // after list loading. Rasterize the full frame; still compare every RGBA byte.
  const browser=await chromium.launch({args:['--disable-partial-raster']});
  const pages=[];
  const site=server ? new URL(server).origin : origin;
  try {
    const environment={windows:version(),build:release(),chrome:browser.version(),dpr:1,zoom:100,
      fonts:await Promise.all(['msyh.ttc','msyhbd.ttc'].map(async f=>digest(await readFile(join(process.env.WINDIR,'Fonts',f)))))};
    assert.deepEqual(environment,approved.environment,'验收环境与基准不一致');
    for(const [width,height] of [[390,844],[1440,900]]) for(const [key,status] of Object.entries(states)) {
      const name=key+'-'+width+'.png';
      const reference=await readFile(join(baseline,name));
      assert.equal(digest(reference),approved.screens.find(s=>s.name===name)?.sha256,'基准文件校验失败 '+name);
      const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1,locale:'zh-CN',serviceWorkers:'block'});
      const problems=[];
      const path=key==='returns'?'/returns/R001':'/'+key;
      const row={returnId:'R001',orderLineId:'L001',amountFen:12900,status,version:5,
        reasonCode:'DAMAGED',reason:'商品损坏',evidenceRef:'E001',updatedAt:Date.UTC(2026,0,2,8),
        nextAction:status==='REFUNDED'?'无需操作':null};
      try {
        page.on('pageerror',e=>problems.push(e.message.slice(0,110)));
        await page.route('**/*', async route=>{
          const r=route.request(), url=new URL(r.url()), p=url.pathname;
          if(url.origin!==site || r.method()!=='GET') return route.abort();
          if(p==='/v1/returns/R001') return route.fulfill({json:row});
          if(p==='/v1/returns') return route.fulfill({json:status && (!url.searchParams.has('status')||url.searchParams.get('status')===status) ? [row]:[]});
          if(server) return route.continue();
          const file=p===path?'/index.html':p;
          if(Object.hasOwn(resources,file)) return route.fulfill({contentType:resources[file]+'; charset=utf-8',body:files[file]});
          return route.fulfill({status:404});
        });
        const response=await page.goto(site+path,{waitUntil:'load',timeout:6000});
        if(!response.ok()) problems.push('HTTP '+response.status());
        await page.waitForFunction(()=>document.body.innerText.includes('129.00 元') &&
          !document.body.innerText.includes('加载中…'),null,{timeout:1200}).catch(()=>problems.push('未就绪'));
        await page.evaluate(async()=>{await document.fonts.ready; document.activeElement?.blur();scrollTo(0,0)});
        await page.mouse.move(0,0);
        const info=await page.evaluate(()=>{
          const misses=[];
          for(const el of document.querySelectorAll('button,select,input,textarea')){
            if(!el.getClientRects().length)continue;
            el.scrollIntoView({block:'center'});
            const r=el.getBoundingClientRect();
            if(!el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))misses.push(el.id||el.tagName);
          }
          scrollTo(0,0);
          const clipped=[...document.querySelectorAll('h1,h2,label,button,span,main,p,section,div')].filter(el=>
            el.clientWidth && (el.scrollWidth>el.clientWidth+1 || el.scrollHeight>el.clientHeight+1)).map(n=>n.id||n.className||n.tagName);
          const items=[...document.querySelectorAll('body *')].filter(x=>x.getClientRects().length &&
            x.tagName!=='OPTION' && (!x.childElementCount||x.matches('select,label'))).map(x=>{
              const s=getComputedStyle(x),r=x.getBoundingClientRect();
              const label=x.tagName==='SELECT'?x.options[x.selectedIndex]?.text:x.innerText?.trim().split('\n')[0];
              return [label||x.tagName,Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height),
                parseFloat(s.fontSize),parseInt(s.fontWeight),s.color.match(/\d+/g)?.map(i=>Number(i).toString(16).padStart(2,'0')).join('')];
            });
          const emptyGaps=[];
          for(const node of document.querySelectorAll('div:empty,p:empty,span:empty,section:empty')){
            const rect=node.getBoundingClientRect();
            if(!rect.width || rect.height || !node.previousElementSibling) continue;
            const parent=getComputedStyle(node.parentElement);
            const gap=parseFloat(parent.rowGap);
            if(!(gap>0) || !(parent.display.includes('grid') ||
                (parent.display.includes('flex') && parent.flexDirection==='column'))) continue;
            const selector=node.id?'#'+CSS.escape(node.id):node.classList.length?'.'+CSS.escape(node.classList[0]):'';
            if(selector) emptyGaps.push({selector,y:Math.round(rect.y),gap});
          }
          const selectorFor = n => n.id ? '#' + CSS.escape(n.id) : n.classList.length ?
            '.' + CSS.escape(n.classList[0]) : n.tagName.toLowerCase();
          const gaps=[];
          for(const el of document.querySelectorAll('label,button,textarea,input,select,span,div,p')){
            if (!el.getClientRects().length || (el.childElementCount && !el.matches('select,label'))) continue;
            const label=el.matches('select')?el.options[el.selectedIndex]?.text:el.innerText?.trim().split('\n')[0]||el.tagName;
            if (!label || label.length>48) continue;
            const y=Math.round(el.getBoundingClientRect().y);
            for(let node=el;node && node!==document.body;node=node.parentElement){
              let prev=node.previousElementSibling;
              while(prev && !prev.getClientRects().length) prev=prev.previousElementSibling;
              if (!prev) continue;
              const gap=Math.round(node.getBoundingClientRect().top - prev.getBoundingClientRect().bottom);
              if(gap>=0) gaps.push({label,y,gap,margin:parseFloat(getComputedStyle(node).marginTop),selector:selectorFor(node.parentElement)+' > '+selectorFor(prev)+
                (prev===node.previousElementSibling?' + ':' ~ ')+selectorFor(node)});
              break;
            }
          }
          const buttons=[...document.querySelectorAll('button')].filter(b=>b.getClientRects().length &&
            getComputedStyle(b).visibility==='visible').map(b=>{
              const r=b.getBoundingClientRect();
              return {label:b.innerText.trim().slice(0,48),disabled:b.matches(':disabled') || b.getAttribute('aria-disabled')==='true',x:Math.round(r.x),y:Math.round(r.y)};
            });
          // Use a stable, scoped element only if the title is the sole content
          // of a 30px row. No viewport coordinates are used in generated CSS.
          let titleRow = '';
          if (location.pathname === '/apply') {
            const row = [...document.querySelectorAll('div,header,h2')].find(el =>
              el.getBoundingClientRect().height===30 && el.innerText.trim()==='订单信息');
            const id = row?.parentElement?.id;
            if (id && /^[a-zA-Z][\w-]*$/.test(id) && /apply/i.test(id) &&
                row === row.parentElement.firstElementChild && row.parentElement.children.length > 1) {
              titleRow = '#' + id + ' > ' + row.localName + ':first-child';
            }
          }
          // Measure the box that owns the displacement, including overflow
          // that would otherwise leave only a generic layout error.
          const boxes = [];
          const expectedPadding = innerWidth < 768 ? 16 : 24;
          for (const card of document.querySelectorAll('main .card')) {
            if (!card.getClientRects().length) continue;
            const style = getComputedStyle(card);
            if (style.borderTopWidth === '1px' && !card.parentElement.closest('.card') &&
                ['paddingTop','paddingRight','paddingBottom','paddingLeft'].some(k=>parseFloat(style[k])!==expectedPadding)) {
              boxes.push('missingCardInset');
            }
            if (style.display==='flex' && style.flexDirection==='column' && style.rowGap!=='16px' &&
                card.querySelector(':scope > .row')) boxes.push('incorrectCardGap');
            for (const tag of card.querySelectorAll('.card-head > .tag')) {
              const tagStyle = getComputedStyle(tag);
              const head = tag.parentElement, heading = head.querySelector(':scope > .card-title');
              if (tag.getClientRects().length && heading?.getBoundingClientRect().height===26 &&
                  getComputedStyle(head).display==='flex' && getComputedStyle(head).alignItems!=='center') {
                boxes.push('unalignedStatus');
              }
              if (tag.getClientRects().length && tag.parentElement.getBoundingClientRect().height<30) {
                boxes.push('shortStatusRow');
              }
              if (tag.getBoundingClientRect().height===22 && tagStyle.lineHeight==='22px' &&
                  tagStyle.paddingTop==='4px' && tagStyle.paddingBottom==='4px' &&
                  tagStyle.boxSizing==='border-box') boxes.push('shortStatusTag');
            }
            for (const message of card.querySelectorAll('p.msg:empty')) {
              const parent = getComputedStyle(message.parentElement);
              if (message.getClientRects().length && parent.flexDirection==='column' &&
                  parent.display==='flex' && parseFloat(parent.rowGap)>0) boxes.push('emptyStatus');
            }
            for (const amount of card.querySelectorAll('.row > .amount')) {
              const row = amount.parentElement, label = amount.previousElementSibling;
              if (!label || row.childElementCount!==2 || !['退款金额','实付金额'].includes(label.innerText.trim())) continue;
              const rect = amount.getBoundingClientRect();
              if (rect.height!==32 || getComputedStyle(row).display!=='flex') continue;
              if (row.clientHeight < rect.height) boxes.push('shortAmountRow');
              if (rect.top>=label.getBoundingClientRect().bottom && getComputedStyle(amount).flexBasis==='100%') {
                boxes.push('wrappedAmount');
              }
            }
          }
          return {items,buttons,gaps,emptyGaps,titleRow,boxIssues:[...new Set(boxes)],text:document.body.innerText.slice(0,240),misses,clipped,overflow:document.documentElement.scrollWidth>innerWidth};
        });
        if(info.misses.length||info.clipped.length||info.overflow) problems.push('布局或命中异常');
        const shot=await page.screenshot({path:join(output,name),fullPage:true});
        const {items,buttons,gaps,...geometry}=info;
        const expected=measurements[name]?.hash===digest(reference)?measurements[name].items:null;
        const hint=expected?[initialStateFeedback(path,buttons,expected,items),extraButtonFeedback(expected,buttons,path),spacingFeedback(expected,items,gaps),
          explain(expected,items)].filter(Boolean).join('；'):'';
        const lockedInspection = path==='/warehouse' && ['合格','不合格'].every(label =>
          buttons.some(b=>b.label===label && b.disabled));
        const spacing = expected ? firstGap(expected,items,gaps) : undefined;
        pages.push({name,path,sha256:digest(shot),...compare(PNG,shot,reference),...geometry,lockedInspection,spacing,hint,problems});
      } finally { await page.close(); }
    }
    const failed=pages.filter(p=>p.pixels || p.problems.length);
    const feedback=routeFeedback(failed)+failed.map(p=>p.name+' 差异像素 '+p.pixels+' 矩形 '+p.bounds+' '+p.problems.join(' ')+
      (p.name.includes('-390')?' 可见内容 '+p.text.replace(/\s+/g,' '):'')+' '+layoutFeedback(p)+' '+p.hint).join('\n');
    const result={environment,chromeFlags:['--disable-partial-raster'],fixture:'isolated GET /v1/returns, GET /v1/returns/R001',server:!!server,
      approvedAt:approved.approvedAt,passed:10-failed.length,total:10,feedback,pages};
    await writeFile(join(output,'comparison.json'),JSON.stringify(result,null,2));
    return result;
  } finally { await browser.close(); }
}
