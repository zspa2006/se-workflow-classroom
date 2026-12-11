import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

test('交付记录与报告保留两种模式的任务、交接与名额变更', async () => {
  const layered = JSON.parse(await readFile(new URL('../records/layered-dev/run.json', import.meta.url), 'utf8'));
  const single = JSON.parse(await readFile(new URL('../records/single-dev/run.json', import.meta.url), 'utf8'));
  const report = await readFile(new URL('../records/report.html', import.meta.url), 'utf8');

  assert.equal(layered.mode, 'layered');
  assert.equal(single.mode, 'single');
  assert.equal(layered.totals.assertionsPassed, 73);
  assert.equal(single.totals.assertionsPassed, 73);
  assert.ok(layered.change.invalidated.length === 2);
  assert.match(report, /quota\.v2/);
  assert.match(report, /D2-T1/);
  assert.match(report, /73\/73/);
  const handoffInputs = layered.moduleRuns
    .flatMap(run => run.tasks)
    .flatMap(task => task.handoff.inputs);
  assert.ok(handoffInputs.some(file => file.path === 'modules/activity/quota-store.mjs' && file.content.includes('version: VERSION')));
});
