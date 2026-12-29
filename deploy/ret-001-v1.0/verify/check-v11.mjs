import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {parseDesignSpec} from '../../../lib/orchestration/contract-freeze.mjs';
import {report} from './report-v11.mjs';

const dir='evidence/v11/';
const read=path=>JSON.parse(fs.readFileSync(dir+path,'utf8'));
const save=(name,data)=>fs.writeFileSync(dir+name,JSON.stringify(data,null,2));
const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const exists=file=>fs.existsSync(dir+file) && fs.statSync(dir+file).size>0;
const spec=parseDesignSpec(fs.readFileSync('tests/RET-001-v1.1.md','utf8'));

function run(log,args,options={}) {
  console.log('node',...args);
  const fd=fs.openSync(dir+log,'w');
  try {
    const result=spawnSync(process.execPath,args,{windowsHide:true,stdio:['ignore',fd,fd],...options});
    if(result.error) throw result.error;
    if(result.status!==0) throw Error('检查未通过，请查看 '+log);
  } finally {fs.closeSync(fd);}
}

// Only evidence produced by the current run may satisfy a gate.
export function verify(runId, full=false) {
  fs.mkdirSync(dir,{recursive:true});
  const checks={}, issues=[], cases=spec.acceptanceCriteria.map(ac=>({
    id:ac.id,module:ac.moduleId,expected:ac.text,actual:null,pass:false,evidenceRefs:[],
  }));
  const result={runId,verdict:'不发布',cases,evidenceRefs:[],checks,issues};
  function publish() {
    save('release.json',result);
    fs.writeFileSync(dir+'report.html',report(result));
    return result;
  }
  publish();
  function step(name,fn){
    try{fn();checks[name]=true;}
    catch(error){checks[name]=false;issues.push(name+' · '+error.message);console.error(issues.at(-1));}
  }
  step('工作台',()=>{
    run('workbench.log',['--test','--test-reporter=spec'],{cwd:resolve('../..')});
    const log=fs.readFileSync(dir+'workbench.log','utf8');
    result.workbench=Number(log.match(/ℹ pass (\d+)/)?.[1]);
    if(!result.workbench || !log.includes('ℹ fail 0'))throw Error('缺少工作台测试结果');
  });
  step('原版回归与回退',()=>{
    run('regression.log',['verify/start.cjs',...(full?['--full']:[])]);
    const summary=read('../summary.json');
    if(summary.ac!==12 || summary.verdict!=='可发布') throw Error('原版回归失败');
    result.regression=summary.passed;
    result.createLoad=read('../load.json');
  });
  step('接口契约',()=>{
    run('contract.log',['scripts/contract-v11.mjs']);
    const {checks}=read('../ret-v11-checks.json');
    if(checks.length!==27 || checks.some(c=>!c.pass)) throw Error('接口检查不完整或不符合');
    result.contract=checks.length;
  });
  step('业务联调',()=>{
    run('live.log',['verify/live-v11.mjs']);
    const live=read('live.json');
    if(!live.ok || live.coverage.length!==6)throw Error('缺少接口覆盖');
    for(const c of cases.filter(c=>c.id!=='AC-09')){
      const entry=live.cases.find(x=>x.id===c.id);
      c.actual=entry?.actual;
      c.evidenceRefs=['live.json'];
      if(c.id==='AC-11') c.evidenceRefs.push('final-390.png','final-1440.png');
      if(c.id==='AC-12') c.evidenceRefs.push('occlusion.png');
      c.pass=!!c.actual && c.evidenceRefs.every(exists);
    }
    result.coverage=live.coverage;
    result.additional=live.additional;
    for(const w of [390,1440]) {
      const flow=live['flow'+w];
      const paid=flow.ledger.filter(x=>x.state==='SUCCESS');
      if(paid.length!==1 || paid[0].amountFen!==12900 || flow.calls.refund!==1 || flow.writes!==1)
        throw Error('单笔退款或重复点击校验异常');
    }
  });
  step('视觉基准',()=>{
    run('visual.log',['verify/visual-v11.mjs']);
    const visual=read('visual.json'), c=cases.find(x=>x.id==='AC-09');
    const valid=visual.screens.filter(s=>s.layout&&s.changed===0&&exists(s.name)&&digest(dir+s.name)===s.sha256);
    c.actual={matches:valid.length,chrome:visual.environment.chrome,environmentMatch:visual.environmentMatch,
      differences:visual.screens.map(s=>[s.name,s.changed])};
    c.evidenceRefs=['visual.json',...visual.screens.map(s=>s.name)];
    c.pass=visual.approved && valid.length===10;
    if(!c.pass) throw Error('环境变化、图片未批准或存在像素差异');
  });
  step('实测压测',()=>{
    if(full || (!process.argv.includes('--audit-existing') && !exists('docs/load-report.json'))) run('load.log',['verify/measured-v11.mjs']);
    run('load-audit.log',['verify/measured-v11.mjs','--check']);
    const m=read('docs/load-report.json');
    if(!m.passed || m.audit.uniqueIds!==20 || m.audit.verifiedRequests!==m.requests) throw Error('压测记录校验失败');
    result.performance=m;
  });
  for(const c of cases) if(!c.pass) issues.push(c.id+' · '+c.module+' 未通过或缺证');
  result.evidenceRefs=[...new Set(['workbench.log','regression.log','../rollback.json','../load.json',
    '../ret-v11-checks.json','../release.json','frozen-contract.json','docs/load-report.json','evidence/load-samples.json',
    ...cases.flatMap(x=>x.evidenceRefs)])];
  result.missing=result.evidenceRefs.filter(file=>!exists(file));
  if(result.missing.length)issues.push('缺少证据 '+result.missing.join(', '));
  if(!issues.length && cases.length===12) result.verdict='可发布';
  result.finished=new Date().toISOString();
  return publish();
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const r=verify('RET-001-v1.1-'+Date.now(),process.argv.includes('--full'));
  console.log(r.verdict,r.cases.filter(c=>c.pass).length+'/12',r.performance ? r.performance.observedP95Ms+' ms' : '压测证据未通过复核');
  if(r.verdict!=='可发布') process.exitCode=1;
}
