import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import { sanitizedEnv } from './workspace-executor.mjs';

// Parse without evaluation. Link browser modules against the supplied sources
// only, so V8 can also report renamed exports before a browser is launched.
const parser = `
  const { SourceTextModule } = require('node:vm');
  const files = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const modules = new Map();
  const result = files.map(({ path, content }) => {
    try {
      const mod = new SourceTextModule(content, { identifier: path });
      modules.set(path, mod);
      return { imports: mod.moduleRequests?.map(r => r.specifier) ?? mod.dependencySpecifiers };
    } catch (e) { return { error: e.message }; }
  });
  const entry = modules.get('public/app.js');
  async function linkPage() {
    if (!entry) return;
    try {
      await entry.link((specifier, from) => {
        if (!specifier.startsWith('./') && !specifier.startsWith('../')) throw new Error('external');
        const path = decodeURIComponent(new URL(specifier, 'file:///' + from.identifier).pathname.slice(1));
        if (!modules.has(path)) throw new Error('external');
        return modules.get(path);
      });
    } catch (error) {
      // Missing, invalid and out-of-scope paths are diagnosed by the parent.
      if (error instanceof SyntaxError) result[files.findIndex(f => f.path === entry.identifier)].error = error.message;
    }
  }
  linkPage().then(() => process.stdout.write(JSON.stringify(result)));
`;

export const testPath = /\.(?:test|spec|case)\.[cm]?js$/i;

export function checkLayout(files, frontend = false, contracts = []) {
  const errors = [];
  for (const f of files) {
    if (/^public\//i.test(f.path) && (/(?:^|\/)contracts?(?:\/|\.)/i.test(f.path)
        || contracts.some(c => c.content.trim() === f.content.trim()))) {
      errors.push(`${f.path} 禁止在 public/ 复制契约，唯一契约位于 src/contracts/`);
    }
  }
  if (frontend) {
    const extra = files.filter(f => !testPath.test(f.path) &&
      !['public/index.html', 'public/styles.css', 'public/app.js'].includes(f.path));
    if (extra.length > 2 || extra.some(f => !/\.m?js$/i.test(f.path))) {
      errors.push('前端请合并为 public/index.html、public/styles.css、public/app.js 及至多两个纯逻辑模块，保留全部测试');
    }
  }
  return errors;
}

export function missingDomIds(html, script) {
  const ids = new Set();
  const markup = html.replace(/<!--[\s\S]*?-->|(<(?:script|style)\b[^>]*>)[\s\S]*?<\/(?:script|style)>/gi, '$1');
  for (const [tag] of markup.matchAll(/<[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
    for (const m of tag.matchAll(/"[^"]*"|'[^']*'|\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      if (m[1] || m[2] || m[3]) ids.add(m[1] || m[2] || m[3]);
    }
  }
  const missing = new Set();
  // Recognise the common local shorthand "const byId = id => document.getElementById(id)".
  const aliases = new Set([...script.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*\(?\s*([\w$]+)\s*\)?\s*=>\s*document\.getElementById\(\s*\2\s*\)/g)]
    .map(match => match[1]));
  // Skip comments and string literals, including example code in test data.
  const call = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|(?<![\w$])([\w$]+)\s*\(\s*(['"`])([^'"`\r\n]+)\2\s*\)/g;
  for (const [, method, , value] of script.matchAll(call)) {
    if (!method || value.includes('${')) continue;
    if (method !== 'getElementById' && method !== 'querySelector' && !aliases.has(method)) continue;
    const id = method === 'querySelector' ? value.match(/^#([\p{L}\p{N}_-]+)$/u)?.[1] : value;
    if (id && !ids.has(id)) missing.add(id);
  }
  return [...missing].sort();
}

export async function checkWorkspace(executor, paths, { frontend = false, contracts = [] } = {}) {
  const available = new Set(await executor.listFiles());
  const files = await Promise.all(paths.map(async path => ({ path, content: await executor.readFileSafe(path) })));
  const errors = checkLayout(files, frontend, contracts);
  const modules = files.filter(f => /\.m?js$/i.test(f.path));
  if (modules.length) {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '-e', parser], {
      input: JSON.stringify(modules), encoding: 'utf8', windowsHide: true,
      timeout: 10000, env: sanitizedEnv(), maxBuffer: 4 * 1024 * 1024,
    });
    if (run.status !== 0) throw new Error(`静态检查器启动失败：${run.error || run.stderr}`);
    JSON.parse(run.stdout).forEach(({ imports, error }, i) => {
      const from = modules[i].path;
      if (error) errors.push(`${from} 语法错误：${error}`);
      for (const spec of imports ?? []) {
        const publicRoot = from.startsWith('public/') && !testPath.test(from) && /^\/(?!\/)/.test(spec);
        if (!publicRoot && !/^\.\.?(?:[\\/]|$)/.test(spec)) continue;
        let target;
        try {
          const rel = decodeURIComponent(spec.split(/[?#]/)[0]).replaceAll('\\', '/');
          target = executor.resolveSafePath(posix.join(publicRoot ? 'public' : posix.dirname(from), rel)).rel;
        } catch {
          errors.push(`${from} → ${spec} 路径越界或无效`);
          continue;
        }
        if (from.startsWith('public/') && !testPath.test(from) && !target.startsWith('public/')) {
          errors.push(`${from} → ${spec} 超出 public/ 静态资源根目录，请通过 HTTP API 读取后端数据，禁止复制契约`);
        }
        if (!available.has(target)) errors.push(`${from} → ${spec} 缺少文件 ${target}`);
      }
    });
  }

  let missingIds = [];
  const app = files.find(f => f.path === 'public/app.js');
  const htmlChanged = paths.includes('public/index.html');
  if (app || frontend || htmlChanged) {
    if (!available.has('public/index.html')) errors.push('缺少 public/index.html');
    const html = available.has('public/index.html') ? await executor.readFileSafe('public/index.html') : '';
    if (available.has('public/app.js')) {
      missingIds = missingDomIds(html, app?.content ?? await executor.readFileSafe('public/app.js'));
      if (missingIds.length) errors.push(`public/app.js 引用了 public/index.html 缺失的 ID：${missingIds.join('、')}`);
    } else if (/<script\b[^>]*\bsrc\s*=\s*["'](?:\.?\/)?app\.js(?:[?#][^"']*)?["']/i.test(html)) {
      errors.push('public/index.html 引用了缺失的 public/app.js');
    }
  }
  return { status: errors.length ? 'failed' : 'passed', errors, missingIds };
}
