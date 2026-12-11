// 执行工作区：把任务归属的文件物化到独立目录，再收集交付文件与摘要。
import {createHash} from 'node:crypto';
import {copyFile, mkdir, readdir, readFile, rm, stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export const appDir = fileURLToPath(new URL('../app/', import.meta.url));
export const v1Dir = fileURLToPath(new URL('./v1/', import.meta.url));

export function digest(content) {
  return 'sha256:' + createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 32);
}

export async function resetWorkspace(directory) {
  await rm(directory, {recursive: true, force: true});
  await mkdir(directory, {recursive: true});
  return directory;
}

export async function putTaskFiles(workspace, task, revision) {
  const written = [];
  for (const relativePath of task.files) {
    const override = join(v1Dir, relativePath);
    const source = revision === 1 && existsSync(override) ? override : join(appDir, relativePath);
    if (!existsSync(source)) throw new Error(`任务 ${task.id} 的实现文件缺失：${relativePath}`);
    const target = join(workspace, relativePath);
    await mkdir(dirname(target), {recursive: true});
    await copyFile(source, target);
    written.push(relativePath);
  }
  return written;
}

export async function putFiles(workspace, files) {
  for (const file of files) {
    const target = join(workspace, file.path);
    await mkdir(dirname(target), {recursive: true});
    await writeText(target, file.content);
  }
}

async function writeText(target, content) {
  const {writeFile} = await import('node:fs/promises');
  await writeFile(target, content, 'utf8');
}

async function walk(directory, base = directory) {
  const entries = await readdir(directory, {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walk(full, base));
    } else if (entry.isFile()) {
      files.push(relative(base, full).split(sep).join('/'));
    }
  }
  return files;
}

export async function readWorkspaceFiles(workspace, {only} = {}) {
  const paths = only ? [...only] : await walk(workspace);
  const files = [];
  for (const path of paths.sort()) {
    const absolute = resolve(workspace, path);
    if (!absolute.startsWith(resolve(workspace) + sep)) throw new Error(`交付路径越界：${path}`);
    const content = await readFile(absolute, 'utf8');
    const info = await stat(absolute);
    files.push({path, content, sha256: digest(content), bytes: info.size});
  }
  return files;
}

export function fileIndex(files) {
  return files.map(file => ({path: file.path, sha256: file.sha256, bytes: file.bytes}));
}

export function fileContentMap(files) {
  return new Map(files.map(file => [file.path, file.content]));
}
