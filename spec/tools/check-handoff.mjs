import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {validateSpec, digestOf} from './validate-spec.mjs';

const source = 'spec/cases/travel';
const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const json = path => JSON.parse(read(path));
const spec = json(source + '/spec.confirmed.json');
const result = validateSpec(spec);
function ready(data) {
  return data.meta.status === 'confirmed' && Boolean(data.meta.digest)
    && data.meta.digest === digestOf(data) && validateSpec(data).ok
    && data.open.every(item => item.status === '已定' && item.chosen?.trim());
}
assert.ok(ready(spec));
console.log(process.version, result.total, 'checks,', result.failed, 'failed', result.digest);
assert.equal(ready(json(source + '/spec.json')), false);
for (const mutate of [
  copy => { delete copy.meta.digest; },
  copy => { copy.rules[0].decision += '修改'; },
  copy => { copy.open[0].status = '待确认'; copy.meta.digest = digestOf(copy); },
  copy => { copy.acceptance[0].evidence = ''; copy.meta.digest = digestOf(copy); }
]) {
  const copy = structuredClone(spec);
  mutate(copy);
  assert.equal(ready(copy), false);
}
console.log('PASS: rejected draft, missing digest, changed rule, unresolved decision, missing evidence');
const temp = mkdtempSync(join(tmpdir(), 'travel-check-'));
const run = (name, ...args) => execFileSync(process.execPath, ['spec/tools/' + name + '.mjs', ...args]);
try {
  const regenerated = join(temp, 'confirmed.json');
  run('apply-decision', source + '/spec.json', source + '/decisions.json', regenerated);
  assert.deepEqual(json(regenerated), spec);
  run('to-legacy', regenerated, temp);
  assert.deepEqual(json(join(temp,'legacy-input.json')), json(source + '/legacy-input.json'));
  const brief = read(join(temp,'spec.brief.md')).trimEnd();
  assert.equal(brief, read(source + '/spec.brief.md').trimEnd());
  assert.ok(brief.length <= 4000);
  console.log('PASS: reconstructed v1.0, legacy JSON and brief', brief.length, '/ 4000');
} finally {
  rmSync(temp, {recursive:true, force:true});
}
