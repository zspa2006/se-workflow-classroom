import {createRetServer} from '../src/server/appServer.js'
import {writeFileSync} from 'node:fs'
const srv=await createRetServer({port:0,host:'127.0.0.1',demoControls:true})
const checks=[]
function check(name,expected,actual){checks.push({name,expected,actual,pass:expected===actual})}
const tokens={}
async function req(role,path,body,key){
 const headers={'Content-Type':'application/json'}
 if(role) headers.Authorization='Bearer '+tokens[role]
 if(key) headers['Idempotency-Key']=key
 const r=await fetch(srv.baseUrl+path,{method:body?'POST':'GET',headers,body:body&&JSON.stringify(body)})
 const data=await r.json().catch(()=>({}))
 return {code:r.status,...{data}}
}
try{
const P='/v1/returns',b='BUYER-1',w='WH-1',c='CS-1',a='DEMO-ADMIN',r='RECON-1'
for(const accountId of [b,w,c,a,r,'BUYER-2']){
 const session=await req(null,'/v1/demo/session',{accountId})
 if(!session.data.token)throw Error(accountId)
 tokens[accountId]=session.data.token
}
for(const path of ['/apply','/returns/RET-000002','/warehouse','/review','/reconcile'])check('GET '+path,200,(await req(null,path)).code)
for(const [role,status] of [[w,'WAIT_INSPECTION'],[c,'REVIEW'],[r,'RECONCILE']]){
 const path=P+'?status='+status
 check(role+' GET '+path,200,(await req(role,path)).code)
}
const receipt=await req(r,P+'/RET-000004/reconcile',{version:5,providerRef:'invalid',evidenceRef:'invalid'})
check('对账 POST 路由存在（非 404）',true,receipt.code!==404)
for(const decision of ['APPROVE','REJECT']){
 const empty=await req(c,P+'/RET-000003/decision',{version:3,decision,reason:'   '})
 check(decision+' 拒绝空白理由',422,empty.code)
}
const dec=await req(c,P+'/RET-000003/decision',{version:3,decision:'REJECT',reason:'未提供有效凭证'})
check('按 v1.1 裁决请求体拒绝退货',200,dec.code)
const body={orderLineId:'OL-DEMO-12900',reasonCode:'DAMAGED'}
const post=(d,k='ret-v11')=>req(b,P,d,k)
check('拒绝指定金额',true,[400,422].includes((await post({...body,amountFen:1},'bad-amount')).code))
const batch=await Promise.all(Array.from({length:20},()=>post(body)))
const id=batch[0].data.returnId,D=P+'/'+id
check('并发20次同一单号',true,!!id&&batch.every(x=>x.data.returnId===id))
check('申请',201,batch[0].code)
check('同行换键',409,(await post(body,'another')).code)
check('同键异参',409,(await post({...body,reasonCode:'QUALITY_ISSUE'})).code)
check('无身份',401,(await req(null,D)).code)
check('跨买家',404,(await req('BUYER-2',D)).code)
const ins={eventId:'v11-pass',result:'PASS',version:batch[0].data.version}
check('买家不能验货',403,(await req(b,D+'/inspection',ins)).code)
check('仓库验货',200,(await req(w,D+'/inspection',ins)).code)
await req(w,D+'/inspection',ins)
const view=(await req(b,D)).data
check('终态','REFUNDED',view.status)
check('金额',12900,view.amountFen)
check('详情含 reason',true,Object.hasOwn(view,'reason'))
check('更新时间为毫秒整数',true,Number.isInteger(view.updatedAt))
const trace=(await req(a,'/v1/demo/control/trace/'+id)).data
check('重复验货后仅一次成功退款',1,trace.successCount)
check('UNWANTED 可提交',201,(await post({orderLineId:'OL-DEMO-LOSE-RESP',reasonCode:'UNWANTED'},'unwanted')).code)
const alt=await post({orderLineId:'OL-DEMO-LOSE-RESP',reasonCode:'NO_LONGER_NEEDED'},'old-code')
console.log('对账 HTTP',receipt.code,'裁决',dec.code,dec.data.error?.code,'旧原因码',alt.code)
console.log('通过',checks.filter(x=>x.pass).length,'总数',checks.length)
console.table(checks.filter(x=>!x.pass))
writeFileSync('evidence/ret-v11-checks.json',JSON.stringify({checks,view,reconcileStatus:receipt.code,decisionError:dec.data.error?.code,legacyReasonStatus:alt.code,refundCalls:trace.calls.refund},null,2))
}finally{await srv.close()}
