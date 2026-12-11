import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DEFECT_PATCHES } from '../demo-defects/registry.mjs';
import { APP_SOURCE_DIR, CASE_ROOT, REPO_ROOT } from './spec-map.mjs';

const execFileAsync = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let importNonce = 0;

export const DEFAULT_WORK_ROOT = join(CASE_ROOT, '.work');

export function sha256Buffer(buffer) {
  return 'sha256:' + createHash('sha256').update(buffer).digest('hex');
}

export async function captureGitCommit(repoRoot = REPO_ROOT) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      windowsHide: true,
      timeout: 5000,
    });
    const sha = stdout.trim();
    return sha || null;
  } catch {
    return null;
  }
}

async function walkFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkFiles(full, base));
    } else if (entry.isFile()) {
      files.push(relative(base, full).split(sep).join('/'));
    }
  }
  return files.sort();
}

export async function computeDirDigests(dir) {
  const relPaths = await walkFiles(dir);
  const digests = [];
  for (const rel of relPaths) {
    const abs = resolve(dir, rel);
    const buf = await readFile(abs);
    const info = await stat(abs);
    digests.push({
      path: rel,
      sha256: sha256Buffer(buf),
      bytes: info.size,
    });
  }
  return digests;
}

async function copyDirectory(sourceDir, targetDir) {
  await mkdir(targetDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectory(src, dst);
    } else if (entry.isFile()) {
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
    }
  }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

export function applyPatchExact(content, patch) {
  if (typeof content !== 'string') {
    const err = new Error(`补丁目标文件内容无效：${patch?.relativePath ?? 'unknown'}`);
    err.code = 'E_PATCH_DRIFT';
    throw err;
  }
  const { relativePath, expectedSnippet, patchedSnippet } = patch ?? {};
  if (typeof expectedSnippet !== 'string' || !expectedSnippet.length) {
    const err = new Error(`补丁缺少有效的 expectedSnippet（文件：${relativePath ?? 'unknown'}）`);
    err.code = 'E_PATCH_DRIFT';
    throw err;
  }
  if (typeof patchedSnippet !== 'string') {
    const err = new Error(`补丁缺少有效的 patchedSnippet（文件：${relativePath ?? 'unknown'}）`);
    err.code = 'E_PATCH_DRIFT';
    throw err;
  }

  const count = countOccurrences(content, expectedSnippet);
  if (count === 0) {
    const err = new Error(
      `补丁基线片段漂移（未找到匹配）：文件 ${relativePath} 中不存在预期片段 ${JSON.stringify(expectedSnippet)}`,
    );
    err.code = 'E_PATCH_DRIFT';
    err.relativePath = relativePath;
    err.matchCount = 0;
    throw err;
  }
  if (count > 1) {
    const err = new Error(
      `补丁基线片段不唯一（找到 ${count} 处匹配）：文件 ${relativePath} 中的预期片段 ${JSON.stringify(expectedSnippet)} 必须精确匹配 1 处`,
    );
    err.code = 'E_PATCH_DRIFT';
    err.relativePath = relativePath;
    err.matchCount = count;
    throw err;
  }

  return content.replace(expectedSnippet, () => patchedSnippet);
}

async function removeDirectorySafe(targetDir) {
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rm(targetDir, { recursive: true, force: true });
      if (!existsSync(targetDir)) return { removed: true, error: null };
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  return {
    removed: !existsSync(targetDir),
    error: lastErr?.message ?? (existsSync(targetDir) ? `目录仍存在：${targetDir}` : null),
  };
}

function assertSafeSegment(segment, label) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(segment)) {
    throw new Error(`非法的 ${label}：${String(segment)}`);
  }
}

export async function prepareModeWorkspace({
  runId,
  mode,
  patches = DEFECT_PATCHES[mode],
  appSourceDir = APP_SOURCE_DIR,
  workRoot = DEFAULT_WORK_ROOT,
} = {}) {
  assertSafeSegment(runId, 'runId');
  assertSafeSegment(mode, 'mode');
  if (!Array.isArray(patches)) {
    throw new Error(`未知的验收模式或缺少补丁定义：${mode}`);
  }

  const rootResolved = resolve(workRoot);
  const runWorkDir = resolve(rootResolved, runId);
  const workspaceDir = resolve(runWorkDir, mode);
  if (!workspaceDir.startsWith(runWorkDir + sep)) {
    throw new Error(`工作区路径越界：${workspaceDir}`);
  }

  await rm(workspaceDir, { recursive: true, force: true });
  await copyDirectory(appSourceDir, workspaceDir);

  const appliedPatches = [];
  try {
    for (const patch of patches) {
      const targetFile = resolve(workspaceDir, patch.relativePath);
      if (!targetFile.startsWith(workspaceDir + sep)) {
        throw new Error(`补丁文件路径越界：${patch.relativePath}`);
      }
      if (!existsSync(targetFile)) {
        const err = new Error(`补丁目标文件不存在（版本漂移）：${patch.relativePath}`);
        err.code = 'E_PATCH_DRIFT';
        err.relativePath = patch.relativePath;
        throw err;
      }
      const originalBuf = await readFile(targetFile);
      const originalText = originalBuf.toString('utf8');
      const patchedText = applyPatchExact(originalText, patch);
      await writeFile(targetFile, patchedText, 'utf8');
      const patchedBuf = await readFile(targetFile);
      appliedPatches.push({
        relativePath: patch.relativePath,
        description: patch.description ?? '',
        fault: patch.fault ?? null,
        matchCount: 1,
        applied: true,
        baselineFileSha256: sha256Buffer(originalBuf),
        patchedFileSha256: sha256Buffer(patchedBuf),
      });
    }
  } catch (err) {
    await removeDirectorySafe(workspaceDir);
    throw err;
  }

  const fileDigests = await computeDirDigests(workspaceDir);
  const serverEntryPath = join(workspaceDir, 'server.mjs');
  const serverFileUrl = pathToFileURL(serverEntryPath).href;

  async function loadServerModule() {
    importNonce += 1;
    const importUrl = `${serverFileUrl}?verify=${encodeURIComponent(`${runId}-${mode}-${importNonce}`)}`;
    const mod = await import(importUrl);
    if (typeof mod?.createCampusServer !== 'function') {
      throw new Error(`隔离副本入口未导出 createCampusServer：${serverEntryPath}`);
    }
    return { ...mod, importUrl };
  }

  async function cleanup() {
    const res = await removeDirectorySafe(workspaceDir);
    return {
      workspaceRemoved: res.removed,
      workspaceDir: relative(REPO_ROOT, workspaceDir).split(sep).join('/'),
      error: res.error,
    };
  }

  return {
    runId,
    mode,
    workspaceDir,
    serverEntryPath,
    patches: appliedPatches,
    fileDigests,
    loadServerModule,
    cleanup,
  };
}

export async function cleanupRunWorkRoot(runId, workRoot = DEFAULT_WORK_ROOT) {
  assertSafeSegment(runId, 'runId');
  const runWorkDir = resolve(workRoot, runId);
  if (!existsSync(runWorkDir)) {
    return { removed: true, error: null };
  }
  return removeDirectorySafe(runWorkDir);
}
