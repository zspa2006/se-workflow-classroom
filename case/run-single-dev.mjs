// 单 DEV 串行模式：同一执行者按任务顺序编码、逐项自检，并完成一次名额接口变更。
import {runMode} from './dev/run-modes.mjs';
import {writeRecords} from './dev/records.mjs';

const record = await runMode('single');
await writeRecords('single-dev', record);

console.log(`单 DEV 串行完成：${record.totals.tasks} 项任务，${record.totals.assertionsPassed}/${record.totals.assertions} 条自检断言通过。`);
console.log(`派发 ${record.totals.dispatches} 次；名额接口变更 ${record.change.id} 已批准，D1/D2 已按 v2 重交。`);
console.log('运行记录：case/records/single-dev/run.json');
