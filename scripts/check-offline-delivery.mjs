// End-to-end regression of the engine, not an online product acceptance.
// Only model replies are fixtures. Start with a new workspace and execute every gate.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullAutoOrchestrator } from '../lib/orchestration/auto-engine.mjs';

const specText = `# 活动票据 v1.0
编号 TIX-101
### M1 票据
POST /tickets 请求头 Idempotency-Key。成功返回 201 和 {ticketId,cents}。
GET /tickets/{id} 返回票面。
- AC-01 同键申请只生成一张票，按主键可查询票面。
### M2 票据页面
交付前置：M1。
- AC-02 模拟一次申请，页面显示 37.50 元。注入按钮遮挡并恢复。
2 个并发用户持续 1 分钟，创建接口响应时间 P95 不超过 500 毫秒。`;

const storeCode = `import { price } from '../../contracts/shared.mjs';
export function ticketStore() {
  const keys = new Map(), tickets = new Map();
  return {
    issue(key) {
      if (keys.has(key)) return keys.get(key);
      const ticketId = 'T' + (keys.size+1);
      const item = {ticketId, cents:price};
      keys.set(key,item); tickets.set(ticketId,item);
      return item;
    },
    get(id) { return tickets.get(id); },
  };
}`;
const app = `export const amount = cents => (cents / 100).toFixed(2);
if (typeof document !== 'undefined') {
  const issue=document.getElementById('issue'), find=document.getElementById('find');
  const ref=document.getElementById('ref'), status=document.getElementById('price');
  const lookup = async () => {
    const record=await (await fetch('/tickets/'+ref.value)).json();
    status.textContent = amount(record.cents)+' 元';
  };
  issue.onclick=async () => {
    const res=await fetch('/tickets',{method:'POST',headers:{'Idempotency-Key':'browser'}});
    ref.value=(await res.json()).ticketId;
    await lookup();
  };
  find.onclick=lookup;
  setTimeout(()=>{issue.disabled=false;find.disabled=false},250);
}`;
const server = `import {createServer as http} from 'node:http';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {ticketStore} from './modules/m1/tickets.mjs';
export function createServer(){
  const store=ticketStore();
  return http((req,res)=>{
    if(req.url==='/health')return res.end('OK');
    if(req.url==='/'||req.url==='/app.js'){
      const script=req.url==='/app.js';
      res.setHeader('Content-Type',script?'text/javascript':'text/html');
      return res.end(readFileSync('public/'+(script?'app.js':'index.html')));
    }
    if(req.url==='/tickets'&&req.method==='POST'){
      res.writeHead(201,{'Content-Type':'application/json'});
      return res.end(JSON.stringify(store.issue(req.headers['idempotency-key'])));
    }
    if(req.url.startsWith('/tickets/')){
      const ticket=store.get(req.url.slice(9));
      if(ticket)return res.end(JSON.stringify(ticket));
    }
    res.writeHead(404);res.end();
  });
}
if(pathToFileURL(process.argv[1]).href===import.meta.url)createServer().listen(Number(process.env.PORT||3000),'127.0.0.1');`;
const head = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
const acceptance = head + `import {createServer} from '../src/server.mjs';
import {readFile} from 'node:fs/promises';
test('AC-01 ticket issue and lookup',async t=>{
  const srv=createServer();
  await new Promise(ok=>srv.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>srv.close(ok)));
  const url='http://127.0.0.1:'+srv.address().port+'/tickets';
  const post=()=>fetch(url,{method:'POST',headers:{'Idempotency-Key':'one'}}).then(r=>r.json());
  const [a,b]=await Promise.all([post(),post()]);
  assert.equal(a.ticketId,b.ticketId);
  assert.equal((await (await fetch(url+'/'+a.ticketId)).json()).cents,3750);
});
test('AC-02 real narrow screen probe',async()=>{
  const report=JSON.parse(await readFile('evidence/visual.json','utf8'));
  const probe=report.viewports.find(v=>v.width===390).interactiveResult.injection;
  assert.equal(probe.blocked.buttonClickable,false);
  assert.equal(probe.restored.buttonClickable,true);
});`;
const flow = {
  ready:'#issue:enabled',
  desktop:[{click:'#issue'},{expect:'#price',text:'37.50'},{capture:'#ref'}],
  mobile:[{set:'#ref',value:'{{id}}'},{click:'#find'},{expect:'#price',text:'37.50'}],
};
const file = (path,content) => ({path,content});
const files = (...items) => ({data:{files:items}});
let repaired = false;
async function fixtureAdapter({taskId, role, userPrompt, systemPrompt}) {
  if (taskId === 'WAVE0-CONTRACT') return files(file('src/contracts/shared.mjs','export const price=3750;'));
  if (role === 'review') return {data:{verdict:'pass',defects:[]}};
  if (taskId === 'T1') return files(
    file('src/modules/m1/tickets.mjs',storeCode),
    file('src/modules/m1/tickets.test.mjs',head+"import {ticketStore} from './tickets.mjs'; test('AC-01 独立编号',()=>{const s=ticketStore();assert.notEqual(s.issue('A').ticketId,s.issue('B').ticketId)});"));
  if (taskId === 'T2') return files(
    file('public/index.html','<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><button disabled id="issue">申请</button><input id="ref"><button disabled id="find">查看</button><output id="price"></output><script type="module" src="/app.js"></script>'),
    file('public/app.js',app),
    file('src/ui/m2/format.test.mjs',head+"import {amount} from '../../../public/app.js'; test('AC-02 金额',()=>assert.equal(amount(3750),'37.50'));"));
  if (taskId === 'INTEGRATION-ASSEMBLE') {
    assert.match(systemPrompt,/browser-flow\.json/);
    // Deliberately omit the browser plan on the first attempt.
    return files(file('src/server.mjs',server),file('tests/acceptance.test.mjs',acceptance),
      file('package.json',JSON.stringify({type:'module',scripts:{start:'node src/server.mjs',test:'node --test'}})),
      file('tests/load-request.json',JSON.stringify({method:'POST',path:'/tickets',headers:{'Idempotency-Key':'key-{{client}}'},body:{seat:'S{{client}}'}})));
  }
  if (taskId === 'INTEGRATION-FIX-1') {
    assert.match(JSON.parse(userPrompt).feedback.join(' '),/browser-flow\.json/);
    repaired = true;
    return files(file('tests/browser-flow.json',JSON.stringify(flow)));
  }
  throw Error(taskId+' '+JSON.stringify(JSON.parse(userPrompt).feedback));
}

const baseRunsDir = await mkdtemp(join(tmpdir(),'offline-engine-'));
try {
  const engine = new FullAutoOrchestrator({specText,baseRunsDir,llmAdapter:fixtureAdapter});
  engine.subscribe(e=>{if(e.type==='log') console.log(e.payload.message.slice(0,220));});
  const result = await engine.run();
  assert.equal(result.status,'delivered',result.stopReason);
  assert.ok(repaired);
  assert.equal(result.metrics.acPassed,2);
  assert.equal(result.visualResult.screenshots.length,3);
  assert.equal(result.visualResult.viewports.find(v=>v.width===1440).interactiveResult.createdIdMatched,true);
  assert.equal(result.loadResult.audit.uniqueIds,2);
  assert.equal(result.deliveryVerification.loadAudit.verifiedRequests,result.loadResult.requests);
  assert.ok(result.deliveryVerification.coldStartPassed);
  assert.ok(result.deliveryVerification.manifestValid);
  const trace = await readFile(join(engine.workspaceDir,'evidence/load-samples.json'),'utf8');
  assert.doesNotMatch(trace,/key-|ticketId|Idempotency|T[0-9]/i);
  console.log('OFFLINE fixture, zero provider requests',result.loadResult.requests,'HTTP requests, P95',result.loadResult.observedP95Ms);
} finally {
  await rm(baseRunsDir,{recursive:true,force:true,maxRetries:5,retryDelay:250});
}
