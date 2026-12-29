import {createRetServer} from '../src/server/appServer.js';
import {createClock} from '../src/server/clock.js';
import assert from 'node:assert/strict';
export const fixed = '2026-01-02T08:00:00.000Z';
export const P = '/v1/returns';
export const D = P+'/R001';
export const apply = {orderLineId:'L001', reasonCode:'DAMAGED'};
export const receipt = {providerRef:'P001',evidenceRef:'E001',version:5};
export async function fixture(options={}) {
  const srv=await createRetServer({host:'127.0.0.1',port:0,skipSeeds:true,clock:createClock(fixed),
    dataFile:null, demoControls:true, ...options});
  const tokens={};
  const roles={buyer:'BUYER-1',other:'BUYER-2',wh:'WH-1',cs:'CS-1',recon:'RECON-1',admin:'DEMO-ADMIN'};
  const history=[];
  async function req(role,path,body,key) {
    const headers={'Content-Type':'application/json'};
    if(role) headers.Authorization='Bearer '+tokens[role];
    if(key) headers['Idempotency-Key']=key;
    const res=await fetch(srv.baseUrl+path,{method:body?'POST':'GET',headers,body:body&&JSON.stringify(body)});
    const data=await res.json();
    if(path!=='/v1/demo/session') history.push({role,path,method:body?'POST':'GET',http:res.status,
      status:data.status,version:data.version,error:data.error?.code,returnId:data.returnId});
    return {code:res.status,data};
  }
  async function ok(role,path,body,key) {
    const {code,data}=await req(role,path,body,key);
    assert.ok(code===200 || code===201,role+' '+path+' HTTP '+code+' '+data.error?.code);
    return data;
  }
  try {
    for(const [role,accountId] of Object.entries(roles)) tokens[role]=(await ok(null,'/v1/demo/session',{accountId})).token;
  } catch(error) {await srv.close();throw error;}
  async function seed(page) {
    if(page==='apply') return;
    const created=await ok('buyer',P,apply,'initial');
    assert.equal(created.returnId,'R001');
    if(page==='warehouse') return;
    if(page==='reconcile') srv.provider.setScript('R001',[{state:'UNKNOWN'}]);
    const after=await ok('wh',D+'/inspection',{eventId:'W1',version:2,result:page==='review'?'FAIL':'PASS'});
    assert.equal(after.status,{review:'REVIEW',reconcile:'RECONCILE',returns:'REFUNDED'}[page]);
    if(page==='reconcile') srv.provider.settleReceipt('R001',12900,'P001');
  }
  return {srv,ok,req,history,seed};
}
