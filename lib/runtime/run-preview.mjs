import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolatedWorkspaceExecutor } from './workspace-executor.mjs';
import { assertCleanForPackaging } from '../orchestration/delivery-agent.mjs';

// A completed CLI run can be inspected after starting the workbench. Do not
// trust paths from a saved snapshot, or resurrect a process from a checkpoint.
export async function completedRun(base, id) {
  if (!/^run-[a-f0-9]{8}$/.test(id)) return null;
  const dir = join(base, id);
  const path = join(dir, 'run-state.json');
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile()) return null;
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (state.runId !== id || !['delivered', 'failed', 'aborted'].includes(state.status)) return null;
    const archive = join(dir, id + '-deliverable.zip');
    state.archivePath = state.status === 'delivered' && (await lstat(archive).catch(() => null))?.isFile() ? archive : null;
    return {
      getSnapshot: () => state,
      executor: new IsolatedWorkspaceExecutor({ rootDir: join(dir, 'workspace') }),
    };
  } catch { return null; }
}

export async function listRuns(base, active) {
  const records = [...active.values()];
  for (const id of await readdir(base).catch(() => [])) {
    if (active.has(id)) continue;
    const saved = await completedRun(base, id);
    if (saved) records.push(saved);
  }
  return records.map(run => {
    const { runId, frozenContract, status, currentStage, startedAt, finishedAt, metrics } = run.getSnapshot();
    return { runId, project: frozenContract?.project, status, currentStage, startedAt, finishedAt, metrics };
  }).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

export async function previewSource(run, taskId, index) {
  const state = run.getSnapshot();
  const files = taskId === 'T0' ? state.frozenContract?.contractFiles.map(f => f.path)
    : taskId === 'T' + (state.tasks.length + 1) ? state.integrationFiles
    : state.taskRecords[taskId]?.files;
  const path = files?.[index];
  if (!path || !/\.(?:[cm]?js|css|html|json)$/i.test(path)) throw new Error('文件不可预览');
  const { executor } = run;
  if (!(await lstat(executor.rootDir)).isDirectory() || !(await executor.listFiles()).includes(path)) throw new Error('文件不可预览');
  const content = await executor.readFileSafe(path);
  assertCleanForPackaging(path, content);
  return { path, content: content.slice(0, 128000), truncated: content.length > 128000 };
}
