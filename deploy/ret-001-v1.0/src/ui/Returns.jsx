import React, {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';

const pages = {
  apply: ['申请退货','买家','BUYER-1'],
  returns: ['退货进度','买家','BUYER-1'],
  warehouse: ['待验货','仓库','WH-1','WAIT_INSPECTION'],
  review: ['验货争议','客服','CS-1','REVIEW'],
  reconcile: ['退款对账','对账员','RECON-1','RECONCILE'],
};
const labels = {
  CHECKING:'资格审核中', WAIT_INSPECTION:'待验货', REVIEW:'人工审核中', APPROVED:'已批准',
  REFUNDING:'退款处理中', RECONCILE:'退款核对中', REFUNDED:'退款成功', REJECTED:'已拒绝',
};
const [,page,id] = location.pathname.split('/');
const [title,role,accountId,status] = pages[page];
document.title = title + ' · 退货与退款';
const base = '/v1/returns';
const selectedLine = new URLSearchParams(location.search).get('line');
const path = page === 'apply' ? '/v1/order-lines' : status ? base+'?status='+status : base+'/'+id;

// Per-tab classroom sessions use the existing local login endpoint. Roles are checked by the server.
let token;
async function request(url, body, key) {
  if (!token) {
    const session = await fetch('/v1/demo/session', {method:'POST', credentials:'omit',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId}),signal:AbortSignal.timeout(10000)});
    if (!session.ok) throw Error('登录失败');
    token = (await session.json()).token;
  }
  const headers = {Authorization:'Bearer '+token};
  if (body) headers['Content-Type']='application/json';
  if (key) headers['Idempotency-Key']=key;
  const res = await fetch(url, {method:body?'POST':'GET',headers,credentials:'omit',
    body:body && JSON.stringify(body),signal:AbortSignal.timeout(12000)});
  if (res.status===401) token=null;
  if (!res.ok) throw Object.assign(Error('加载失败'), {status:res.status});
  return res.json();
}

function Field({name,children,kind=''}) {
  return <div className="field"><span>{name}</span><div className={kind}>{children ?? '—'}</div></div>;
}
function Amount({fen, name='退款金额'}) {
  const display = Number.isSafeInteger(fen) ? Math.floor(fen/100)+'.'+String(fen%100).padStart(2,'0')+' 元' : '—';
  return <Field name={name} kind="amount">{display}</Field>;
}
function Heading({item,detail}) {
  return <div className="head"><h2>{detail && '退货单号 '}{item.returnId}</h2>
    <span className={'badge '+item.status}>{labels[item.status] ?? '—'}</span></div>;
}
function Failure({retry, conflict=false}) {
  return <><p role="alert">{conflict?'记录已更新，请刷新':'加载失败'}</p>
    <div className="actions"><button onClick={retry}>{conflict?'刷新':'重试'}</button></div></>;
}
function Apply({line,reload}) {
  const [reason,setReason]=useState('');
  const [state,setState]=useState('');
  const pending=useRef(null);
  const busy=useRef(false);
  async function submit() {
    if (!reason || busy.current || state==='conflict') return;
    busy.current=true;
    pending.current ??= {key:crypto.randomUUID(),body:{orderLineId:line.orderLineId,reasonCode:reason}};
    setState('sending');
    try {
      const {returnId}=await request(base,pending.current.body,pending.current.key);
      location.assign('/returns/'+encodeURIComponent(returnId));
    } catch (error) {
      setState(error.status===409?'conflict':'retry');
      busy.current=false;
    }
  }
  return <section><h2>订单信息</h2>
    <Field name="订单行">{line.orderLineId}</Field>
    <Amount name="实付金额" fen={line.amountFen}/>
    <label>退货原因<select disabled={!!state} value={reason} onChange={e=>setReason(e.target.value)}>
      <option value="">请选择原因</option><option value="DAMAGED">商品损坏</option><option value="UNWANTED">不想要了</option>
    </select></label>
    {state==='conflict'?<Failure retry={reload} conflict/>:
      <div className="actions"><button disabled={!reason || state==='sending'} onClick={submit}>
        {state==='sending'?'处理中…':state==='retry'?'重试':'提交申请'}</button></div>}
  </section>;
}
function Detail({item,reload}) {
  const time = item.updatedAt==null ? '—' : new Date(item.updatedAt).toISOString().slice(0,19).replace('T',' ')+' UTC';
  return <section><Heading item={item} detail/>
    <Amount fen={item.amountFen}/>
    <Field name="更新时间" kind="time">{time}</Field>
    <Field name="下一步">{item.nextAction}</Field>
    {item.status==='REJECTED' && <Field name="原因">{item.reason}</Field>}
    <div className="actions"><button onClick={reload}>刷新</button></div>
  </section>;
}
function Task({item,reload}) {
  const [reason,setReason]=useState('');
  const [ref,setRef]=useState('');
  const [evidence,setEvidence]=useState('');
  const [state,setState]=useState('');
  const busy=useRef(false);
  const disabled=!!state || (page==='review' && !reason.trim()) ||
    (page==='reconcile' && (!ref.trim() || !evidence.trim()));
  async function write(action) {
    if (busy.current || disabled) return;
    busy.current=true;
    setState('sending');
    const {version,returnId}=item;
    const [route,body]= page==='warehouse' ? ['inspection',{eventId:crypto.randomUUID(),result:action,version}]
      : page==='review' ? ['decision',{decision:action,reason:reason.trim(),version}]
      : ['reconcile',{version,providerRef:ref.trim(),evidenceRef:evidence.trim()}];
    try {
      const result=await request(base+'/'+encodeURIComponent(returnId)+'/'+route,body);
      await reload(page==='reconcile' && result.status==='RECONCILE' ? returnId : null);
    } catch (error) {
      setState(error.status===409?'conflict':'error');
    }
  }
  function button(label,action,danger=false) {
    return <button className={danger?'danger':''} disabled={disabled} onClick={()=>write(action)}>{label}</button>;
  }
  return <section><Heading item={item}/>
    <Field name="订单行">{item.orderLineId}</Field>
    <Amount fen={item.amountFen}/>
    <Field name="原因">{item.reason}</Field>
    <Field name="证据">{item.evidenceRef}</Field>
    {page==='review' && <label>裁决理由<textarea disabled={!!state} value={reason} onChange={e=>setReason(e.target.value)}/></label>}
    {page==='reconcile' && <>
      <label>渠道流水号<input disabled={!!state} value={ref} onChange={e=>setRef(e.target.value)}/></label>
      <label>回执引用<input disabled={!!state} value={evidence} onChange={e=>setEvidence(e.target.value)}/></label>
      {item.pending && <p role="alert">回执未核实，仍需人工核对</p>}
    </>}
    <div className="actions">
      {page==='warehouse'?<>{button('合格','PASS')}{button('不合格','FAIL',true)}</>:
       page==='review'?<>{button('批准','APPROVE')}{button('拒绝','REJECT',true)}</>:button('核实成功')}
    </div>
    {(state==='conflict'||state==='error') && <Failure retry={reload} conflict={state==='conflict'}/>}
  </section>;
}
function App() {
  const [data,setData]=useState(null);
  const [filter,setFilter]=useState('');
  const reading=useRef(false);
  async function reload(pendingId) {
    if (reading.current) return;
    reading.current=true;
    setData(null);
    try {
      const response=await request(path);
      if (page==='apply') {
        const lines=response.items;
        const line=selectedLine ? lines.find(x=>x.orderLineId===selectedLine) :
          lines.find(x=>!x.returnId && (x.orderLineId==='L001'||x.orderLineId.startsWith('OL-DEMO-')));
        if (line?.returnId) return location.replace('/returns/'+encodeURIComponent(line.returnId));
        setData(line || {empty:true});
      } else if (status) {
        setData(response.items.filter(x=>x.status===status).map(x=>({...x,pending:x.returnId===pendingId})));
      } else setData(response);
    } catch {setData({failed:true});}
    finally {reading.current=false;}
  }
  useEffect(()=>{reload();},[]);
  const list=status && Array.isArray(data) ? data.filter(x=>!filter||x.inspectionResult===filter) : [];
  const refresh=()=>reload();
  return <><header><div><strong>退货与退款</strong><span>{role}</span></div></header>
    <main><h1>{title}</h1>
      {!data?<p role="status">加载中…</p>:data.failed?<section><Failure retry={refresh}/></section>:
       data.empty?<p>暂无记录</p>:page==='apply'?<Apply line={data} reload={refresh}/>:
       page==='returns'?<Detail item={data} reload={refresh}/>:<>
        {page==='review' && <select aria-label="筛选争议" value={filter} onChange={e=>setFilter(e.target.value)}>
          <option value="">全部</option><option value="FAIL">验货失败</option><option value="TIMEOUT">验货超时</option>
        </select>}
        {list.length ? list.map(item=><Task key={item.returnId+':'+item.version} item={item} reload={reload}/>):<p>暂无记录</p>}
       </>}
    </main></>;
}
createRoot(document.getElementById('root')).render(<App/>);
