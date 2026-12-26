import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';

const SECRET_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|DEEPSEEK|OPENAI|ANTHROPIC|GEMINI|AWS_|GH_|GITHUB_|^NODE_TEST_CONTEXT$)/i;
const ALLOWED_BINARIES = new Set(['node', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'python', 'python3', 'pytest']);

/**
 * 剥离宿主机密钥和敏感环境变量，避免向生成项目暴露任何凭证。
 */
export function sanitizedEnv(extra = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_PATTERN.test(k)) continue;
    clean[k] = v;
  }
  return {
    ...clean,
    NODE_ENV: 'test',
    CI: '1',
    NO_COLOR: '1',
    ...extra,
  };
}

/**
 * 分配一个本机 127.0.0.1 可用的临时端口。
 */
export function allocateFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

/**
 * 受控隔离工作区执行器：
 * - 严格路径隔离（防止目录穿越、绝对路径、符号链接逃逸、写 .git）
 * - 写锁冲突检测
 * - 剥离宿主机密钥的受控命令执行（带超时与输出截断保护）
 * - 前后端服务进程、端口和超时生命周期管理
 */
export class IsolatedWorkspaceExecutor {
  constructor({ rootDir, maxOutputBytes = 256 * 1024, defaultTimeoutMs = 60000 }) {
    if (!rootDir) throw new Error('必须指定隔离工作区根目录');
    this.rootDir = resolve(rootDir);
    this.maxOutputBytes = maxOutputBytes;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.activeLocks = new Map(); // normalizedRelPath -> ownerTaskId
    this.managedProcesses = new Map(); // name -> { proc, port, url, logs }
  }

  async init({ clean = false } = {}) {
    if (clean && existsSync(this.rootDir)) {
      await rm(this.rootDir, { recursive: true, force: true });
    }
    await mkdir(this.rootDir, { recursive: true });
  }

  /**
   * 校验并解析工作区相对路径，拒绝越界路径、驱动器盘符、隐藏 .git 目录等。
   */
  resolveSafePath(relPath) {
    if (typeof relPath !== 'string' || !relPath.trim()) {
      throw new Error('文件路径不能为空');
    }
    const cleaned = relPath.replaceAll('\\', '/').trim();
    if (isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('/')) {
      throw new Error(`禁止使用绝对路径：${relPath}`);
    }
    const norm = normalize(cleaned).replaceAll('\\', '/');
    if (norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      throw new Error(`禁止路径穿越：${relPath}`);
    }
    if (norm === '.git' || norm.startsWith('.git/') || norm.includes('/.git/')) {
      throw new Error(`禁止读写 .git 目录：${relPath}`);
    }
    const fullPath = resolve(this.rootDir, norm);
    const rel = relative(this.rootDir, fullPath).replaceAll('\\', '/');
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`路径超出工作区范围：${relPath}`);
    }
    return { rel, fullPath };
  }

  acquireWriteLock(relPath, ownerTaskId) {
    const { rel } = this.resolveSafePath(relPath);
    const current = this.activeLocks.get(rel);
    if (current && current !== ownerTaskId) {
      throw new Error(`写范围冲突：文件 ${rel} 正在被 ${current} 占用`);
    }
    this.activeLocks.set(rel, ownerTaskId);
    return () => {
      if (this.activeLocks.get(rel) === ownerTaskId) this.activeLocks.delete(rel);
    };
  }

  async writeFileSafe(relPath, content, { ownerTaskId = 'system', binary = false } = {}) {
    if (binary ? !Buffer.isBuffer(content) : typeof content !== 'string') throw new Error(`文件内容类型不匹配：${relPath}`);
    const release = this.acquireWriteLock(relPath, ownerTaskId);
    try {
      const { rel, fullPath } = this.resolveSafePath(relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      if (existsSync(fullPath)) {
        const st = await lstat(fullPath);
        if (st.isSymbolicLink()) throw new Error(`禁止覆盖符号链接：${rel}`);
      }
      await writeFile(fullPath, content, 'utf8');
      return {
        path: rel,
        bytes: Buffer.byteLength(content, 'utf8'),
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    } finally {
      release();
    }
  }

  async readFileSafe(relPath) {
    const { rel, fullPath } = this.resolveSafePath(relPath);
    const st = await lstat(fullPath);
    if (st.isSymbolicLink()) throw new Error(`禁止读取符号链接：${rel}`);
    return await readFile(fullPath, 'utf8');
  }

  async listFiles(subDir = '') {
    const base = subDir ? this.resolveSafePath(subDir).fullPath : this.rootDir;
    if (!existsSync(base)) return [];
    const results = [];
    const walk = async dir => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = resolve(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          results.push(relative(this.rootDir, full).replaceAll('\\', '/'));
        }
      }
    };
    await walk(base);
    return results.sort();
  }

  /**
   * 在隔离工作区执行受控命令，采集 stdout、stderr、exitCode 和耗时。
   */
  async runCommand(command, args = [], { timeoutMs = this.defaultTimeoutMs, env = {}, cwd = '' } = {}) {
    const bin = String(command || '').trim();
    const baseBin = bin === process.execPath ? 'node' : bin.toLowerCase();
    if (bin !== process.execPath && !ALLOWED_BINARIES.has(baseBin)) {
      throw new Error(`命令不在安全白名单中：${bin}`);
    }
    const workDir = cwd ? this.resolveSafePath(cwd).fullPath : this.rootDir;
    const started = Date.now();

    return await new Promise(resolveRun => {
      const proc = spawn(bin, args, {
        cwd: workDir,
        env: sanitizedEnv(env),
        detached: process.platform !== 'win32',
        windowsHide: true,
        shell: process.platform === 'win32' && /\.cmd$/i.test(bin),
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const append = (curr, chunk) => {
        if (curr.length >= this.maxOutputBytes) return curr;
        return (curr + chunk.toString('utf8')).slice(0, this.maxOutputBytes);
      };
      proc.stdout?.on('data', d => { stdout = append(stdout, d); });
      proc.stderr?.on('data', d => { stderr = append(stderr, d); });

      const timer = setTimeout(() => {
        timedOut = true;
        // node --test spawns one child per file. Kill the entire test tree.
        if (!proc.pid || proc.exitCode !== null) return;
        if (process.platform === 'win32') {
          const killer = resolve(process.env.SystemRoot, 'System32', 'taskkill.exe');
          spawnSync(killer, ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        } else {
          try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
        }
        try { proc.kill('SIGKILL'); } catch {}
      }, timeoutMs);

      proc.on('error', err => {
        clearTimeout(timer);
        resolveRun({
          command: [bin, ...args].join(' '),
          exitCode: -1,
          timedOut: false,
          stdout,
          stderr: (stderr + '\n' + err.message).trim(),
          durationMs: Date.now() - started,
        });
      });

      proc.on('close', code => {
        clearTimeout(timer);
        resolveRun({
          command: [bin, ...args].join(' '),
          exitCode: timedOut ? 124 : (code ?? -1),
          timedOut,
          stdout,
          stderr,
          durationMs: Date.now() - started,
        });
      });
    });
  }

  /**
   * 启动受管服务进程（自动分配端口、健康检查、日志采集）。
   */
  async startServer({ name = 'app', entryFile, args = [], healthPath = '/', timeoutMs = 15000, env = {} }) {
    if (this.managedProcesses.has(name)) {
      await this.stopServer(name);
    }
    const { fullPath } = this.resolveSafePath(entryFile);
    const port = await allocateFreePort();
    const url = `http://127.0.0.1:${port}`;
    const logs = { stdout: '', stderr: '' };

    const proc = spawn(process.execPath, [fullPath, ...args], {
      cwd: this.rootDir,
      env: sanitizedEnv({ PORT: String(port), HOST: '127.0.0.1', ...env }),
      windowsHide: true,
    });
    proc.stdout?.on('data', d => { logs.stdout = (logs.stdout + d.toString('utf8')).slice(-32768); });
    proc.stderr?.on('data', d => { logs.stderr = (logs.stderr + d.toString('utf8')).slice(-32768); });

    let exited = false;
    let exitCode = null;
    proc.once('close', code => { exited = true; exitCode = code; });

    this.managedProcesses.set(name, { proc, port, url, logs });

    const deadline = Date.now() + timeoutMs;
    const probeUrl = url + (healthPath.startsWith('/') ? healthPath : '/' + healthPath);
    while (Date.now() < deadline) {
      if (exited) {
        this.managedProcesses.delete(name);
        throw new Error(`服务 ${name} 提前退出（exitCode=${exitCode}）：${logs.stderr || logs.stdout}`);
      }
      try {
        const res = await fetch(probeUrl, { signal: AbortSignal.timeout(1500) });
        await res.body?.cancel();
        if (res.ok && !res.redirected) {
          return { name, port, url, healthStatus: res.status, logs };
        }
        logs.lastHealth = res.status;
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }

    await this.stopServer(name);
    throw new Error(`等待服务 ${name} 在 ${probeUrl} 就绪超时（>${timeoutMs}ms，HTTP ${logs.lastHealth || '未响应'}）。stderr=${logs.stderr.slice(0, 400)}`);
  }

  async stopServer(name) {
    const entry = this.managedProcesses.get(name);
    if (!entry) return;
    this.managedProcesses.delete(name);
    try {
      entry.proc.kill('SIGTERM');
    } catch {}
    await new Promise(resolveStop => {
      const timer = setTimeout(() => {
        try { entry.proc.kill('SIGKILL'); } catch {}
        resolveStop();
      }, 2500);
      entry.proc.once('close', () => {
        clearTimeout(timer);
        resolveStop();
      });
    });
  }

  async stopAllServers() {
    for (const name of [...this.managedProcesses.keys()]) {
      await this.stopServer(name);
    }
  }
}
