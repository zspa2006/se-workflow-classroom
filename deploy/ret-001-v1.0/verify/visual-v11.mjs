import {chromium} from 'playwright-core';
import {PNG} from 'pngjs';
import fs from 'node:fs';
import os from 'node:os';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {fixture} from './fixture-v11.mjs';

const pages=['apply','returns','warehouse','review','reconcile'];
const sizes=[[390,844],[1440,900]];
const names=sizes.flatMap(([w])=>pages.map(p=>p+'-'+w+'.png'));
const dir='evidence/v11';
const base='verify/baseline-v11';
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const save=(file,data)=>fs.writeFileSync(file,JSON.stringify(data,null,2));
function diff(file,other) {
  const a=PNG.sync.read(fs.readFileSync(file)), b=PNG.sync.read(fs.readFileSync(other));
  if(a.width!==b.width || a.height!==b.height) return 'size mismatch';
  let pixels=0;
  for(let i=0;i<a.data.length;i+=4) if(a.data.readUInt32LE(i)!==b.data.readUInt32LE(i)) pixels++;
  return pixels;
}
function lock() {
  const manifest=read(dir+'/visual.json');
  assert.equal(manifest.screens.length,10);
  assert.ok(manifest.screens.every(s=>s.layout));
  fs.mkdirSync(base,{recursive:true});
  assert.ok(!fs.existsSync(base+'/approved.json'),'已锁定，不能自动覆盖已有基准');
  for(const name of names) {
    const file=dir+'/'+name;
    assert.equal(hash(file),manifest.screens.find(s=>s.name===name).sha256);
    fs.copyFileSync(file,base+'/'+name);
  }
  save(base+'/approved.json',{environment:manifest.environment,screens:manifest.screens.map(({name,sha256,width,height})=>({name,sha256,width,height})),approvedAt:new Date().toISOString()});
}
export async function geometry(page) {
  return page.evaluate(()=>{
    const all=selector=>Array.from(document.querySelectorAll(selector));
    const clipped=all('section, .field, .field>div, h1, h2, button, label, .badge, input, textarea, select').filter(n=>
      n.scrollWidth>n.clientWidth+1 || n.scrollHeight>n.clientHeight+1).map(n=>n.outerHTML.slice(0,70));
    const controls=all('button, input, textarea, select').map(el=>{
      el.scrollIntoView({block:'center',inline:'nearest'});
      const r=el.getBoundingClientRect();
      const hit=el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      return {name:el.innerText||el.tagName,hit,width:r.width,height:r.height};
    });
    scrollTo(0,0);
    return {overflow:document.documentElement.scrollWidth>innerWidth,clipped,controls,dpr:devicePixelRatio,
      content:document.querySelector('main').innerText};
  });
}
async function capture() {
  fs.mkdirSync(dir,{recursive:true});
  const browser=await chromium.launch();
  try {
    const environment={windows:os.version(),build:os.release(),chrome:browser.version(),dpr:1,zoom:100,
      fonts:['msyh.ttc','msyhbd.ttc'].map(f=>hash(process.env.WINDIR+'/Fonts/'+f))};
    const approved=fs.existsSync(base+'/approved.json') ? read(base+'/approved.json'):null;
    const environmentMatch=!!approved && JSON.stringify(approved.environment)===JSON.stringify(environment);
    const screens=[];
    save(dir+'/visual.json',{environment,screens,approved:false});
    for(const [width,height] of sizes) for(const key of pages) {
      const {srv,seed}=await fixture();
      const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:1,locale:'zh-CN'});
      try {
        await seed(key);
        await page.goto(srv.baseUrl+'/'+(key==='returns'?'returns/R001':key));
        await page.locator('.amount').waitFor({timeout:5000});
        await page.evaluate(async()=>{await document.fonts.ready; document.activeElement.blur()});
        await page.mouse.move(0,0);
        const metrics=await geometry(page);
        const layout=metrics.dpr===1 && !metrics.overflow && !metrics.clipped.length &&
          metrics.controls.every(c=>c.hit && c.height>=44);
        assert.match(metrics.content,/129\.00 元/);
        if(key!=='apply') assert.match(metrics.content,/R001/);
        if(key==='returns') assert.match(metrics.content,/2026-01-02 08:00:00 UTC/);
        if(['warehouse','review','reconcile'].includes(key)) assert.match(metrics.content,/商品损坏[\s\S]*E001/);
        const name=key+'-'+width+'.png',file=dir+'/'+name;
        await page.screenshot({path:file,fullPage:true});
        const initial=dir+'/candidate-'+name;
        if(!fs.existsSync(initial)) fs.copyFileSync(file,initial);
        const target=base+'/'+name;
        const known=approved && fs.existsSync(target) && approved.screens.find(s=>s.name===name)?.sha256===hash(target);
        const changed=known?diff(file,target):null;
        const repeatDiff=diff(file,initial);
        screens.push({name,sha256:hash(file),width,height,layout,changed,repeatDiff,...metrics});
        console.log(name,layout,changed,repeatDiff,metrics.clipped);
      } finally {await page.close();await srv.close();}
    }
    const result={environment,screens,environmentMatch,approved:environmentMatch&&screens.every(s=>s.changed===0&&s.layout)};
    save(dir+'/visual.json',result);
    const cards=screens.map(s=>'<figure><figcaption>'+s.name+'</figcaption><a href="'+s.name+'"><img src="'+s.name+'"></a></figure>').join('');
    fs.writeFileSync(dir+'/index.html','<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>RET-001 v1.1 视觉复核</title><style>body{font:16px Microsoft YaHei;margin:32px;color:#172033}article{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}figure{margin:0}img{width:100%;border:1px solid #dce2ea}figcaption{padding:12px 0}@media(max-width:950px){article{grid-template-columns:1fr 1fr}}</style><h1>RET-001 v1.1 视觉复核</h1><p>点击图片查看原尺寸。首行为 390 × 844，第二行为 1440 × 900。</p><article>'+cards+'</article></html>');
    assert.ok(screens.every(s=>s.layout),'布局或按钮命中异常');
  } finally {await browser.close();}
}
if(process.argv.includes('--approve-reviewed')) lock();
else await capture();
