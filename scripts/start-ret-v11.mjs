// Launch both local services without changing or terminating existing classroom sessions.
import {createRetServer} from '../deploy/ret-001-v1.0/src/server/appServer.js';
process.env.SE_WORKFLOW_PORT='8767';
process.env.SE_RET_V11='1';
const port=8811;
const url='http://127.0.0.1:'+port;
let running;
try {
  running=await (await fetch(url+'/health',{redirect:'error',signal:AbortSignal.timeout(1500)})).json();
} catch {}
if (running?.spec!=='RET-001-v1.1') {
  await createRetServer({host:'127.0.0.1',port,liveClock:true,v11Home:true,dataFile:null,logger:console});
}
console.log('RET-001 v1.1 '+url+'/');
await import('../server.mjs');
