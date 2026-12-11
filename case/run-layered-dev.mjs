// 分层 DEV 模式：活动管理与报名管理各由「主 DEV + Worker」执行，按任务交接，并完成一次名额接口变更。
import {runMode} from './dev/run-modes.mjs';
import {writeRecords} from './dev/records.mjs';

const record = await runMode('layered');
await writeRecords('layered-dev', record);

console.log(`分层 DEV 完成：${record.totals.tasks} 项任务，${record.totals.assertionsPassed}/${record.totals.assertions} 条自检断言通过。`);
console.log(`派发 ${record.totals.dispatches} 次；名额接口变更 ${record.change.id} 已批准，D1/D2 已按 v2 重交。`);
console.log('运行记录：case/records/layered-dev/run.json');
