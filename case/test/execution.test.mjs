import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runMode} from '../dev/run-modes.mjs';

const appDir = new URL('../app/', import.meta.url);

test('分层与单 DEV 两种模式完成同一任务集，并按 CR1 重交', async () => {
  const layered = await runMode('layered');
  const single = await runMode('single');

  for (const record of [layered, single]) {
    assert.equal(record.totals.tasks, 12);
    assert.equal(record.totals.assertions, 73);
    assert.equal(record.totals.assertionsPassed, 73);
    assert.equal(record.totals.dispatches, 4);
    assert.equal(record.router.modules.every(module => module.status === 'completed'), true);
    assert.equal(record.router.changes[0].status, 'approved');
    assert.deepEqual(record.change.affectedModuleIds, ['D1', 'D2']);
    assert.deepEqual(record.change.redelivery.map(item => [item.moduleId, item.revision]), [['D1', 2], ['D2', 2]]);
  }

  const layeredD2V1 = layered.moduleRuns.find(run => run.moduleId === 'D2' && run.revision === 1);
  const layeredD2V2 = layered.moduleRuns.find(run => run.moduleId === 'D2' && run.revision === 2);
  const firstV1 = layeredD2V1.tasks.find(task => task.id === 'D2-T1');
  const firstV2 = layeredD2V2.tasks.find(task => task.id === 'D2-T1');
  const quotaV1 = firstV1.handoff.inputs.find(file => file.path === 'modules/activity/quota-store.mjs');
  const quotaV2 = firstV2.handoff.inputs.find(file => file.path === 'modules/activity/quota-store.mjs');
  assert.match(quotaV1.content, /const VERSION = 1;/);
  assert.match(quotaV2.content, /const VERSION = 2;/);
  assert.match(quotaV2.source, /^D1 模块交付 v2$/);
  assert.equal(firstV1.handoff.kind, 'task-handoff');

  const delivered = firstV2.delivery.files.find(file => file.path === 'modules/registration/registration-service.mjs');
  const canonical = await readFile(new URL('modules/registration/registration-service.mjs', appDir), 'utf8');
  assert.equal(delivered.content, canonical);
  assert.match(delivered.content, /const \{result, remaining\} = reservation;/);

  const singleD2 = single.moduleRuns.find(run => run.moduleId === 'D2' && run.revision === 1);
  const singleTask = singleD2.tasks.find(task => task.id === 'D2-T1');
  assert.equal(singleTask.owner, '单 DEV');
  assert.equal(singleTask.handoff.kind, 'cumulative-context');
  assert.ok(singleTask.handoff.inputs.some(file => file.path === 'server.mjs'));
  assert.equal(single.moduleRuns.every(run => run.mainDev.length === 0), true);
});
