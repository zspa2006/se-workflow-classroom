import { expandApiPaths } from '../spec-paths.mjs';
import { createHash } from 'node:crypto';
import { compileFunction } from 'node:vm';

function sha256(value) {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

/**
 * 从任意 Markdown 设计规格中提取结构化需求、模块、API、函数签名、状态机、错误码、数据模型、依赖与测试矩阵。
 * 通用解析器：不针对任何单一案例硬编码业务答案。
 */
export function parseDesignSpec(specText) {
  if (typeof specText !== 'string' || specText.trim().length < 20) {
    throw new Error('设计规格正文不能为空且不少于 20 字');
  }
  const text = specText.replace(/\r\n/g, '\n').trim();
  const lines = expandApiPaths(text).split('\n');
  const mockDeps = new Map();
  for (const line of lines.filter(s=>/冻结接口|契约依赖/.test(s))) {
    for (const [,owner,refs] of line.matchAll(/\b([MD]\d+)\s*依(?:赖)?\s*((?:[MD]\d+)(?:\s*[/、]\s*[MD]\d+\b(?!\s*依))*)/g)) {
      mockDeps.set(owner, refs.match(/[MD]\d+/g));
    }
  }

  // 1. 标题与编号
  const titleMatch = text.match(/^#\s+(.+)$/m);
  const project = titleMatch ? titleMatch[1].trim() : '未命名软件项目';
  const specIdMatch = text.match(/(?:编号|ID|Spec\s*ID)\s*[：:\s]\s*([A-Z][A-Z0-9_-]{1,30})/i);
  const versionMatch = text.match(/\bv(\d+\.\d+(?:\.\d+)?)\b/i);
  const specId = specIdMatch?.[1].toUpperCase() || project.match(/^([A-Z][A-Z0-9_-]*-\d+)\b/)?.[1] || 'SPEC-' + sha256(project).slice(0, 6).toUpperCase();
  const specVersion = versionMatch ? `v${versionMatch[1]}` : 'v1.0';

  // 2. 提取所有带编号的验收标准 AC-xx / R-xx
  const acceptanceCriteria = [];
  const seenAc = new Set();
  for (const line of lines) {
    const m = line.match(/^\s*[-*•]?\s*(AC-0*[1-9]\d*|R[1-9]\d*)(?=[\s:：·.．、–—|｜-])[\s:：·.．、–—|｜-]*(.+)$/);
    if (!m) continue;
    const rawId = m[1];
    const normalizedId = rawId.startsWith('AC-')
      ? 'AC-' + rawId.slice(3).padStart(2, '0')
      : rawId;
    const desc = m[2].trim();
    if (!desc || seenAc.has(normalizedId)) continue;
    seenAc.add(normalizedId);
    acceptanceCriteria.push({ id: normalizedId, text: desc, moduleId: null });
  }

  // 3. 提取模块段落（支持 ### M1 ..., ### D1 ..., ### 模块1 ... 等格式）
  const modules = [];
  const moduleHeadingRegex = /^###\s+([A-Za-z][A-Za-z0-9_-]{0,12})\s+(.+)$/;
  let current = null;

  function flushModule() {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    const apis = [];
    for (const m of body.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_./{}:-]+)/g)) {
      apis.push({ method: m[1], path: m[2] });
    }
    const functions = [];
    for (const m of body.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^()\n]{0,120})\)/g)) {
      if (['if', 'for', 'while', 'switch', 'catch', 'return'].includes(m[1])) continue;
      functions.push({ name: m[1], signature: `${m[1]}(${m[2].trim()})` });
    }
    // 交付前置与契约依赖
    const depMatch = body.match(/交付前置\s*[：:]\s*([^\n。]+)/);
    const contractDepMatch = body.match(/(?:仅引用冻结接口|契约依赖|引用契约)\s*[：:]\s*([^\n。]+)/);
    const extractIds = str => {
      if (!str || /^无\b/.test(str.trim())) return [];
      return unique([...str.matchAll(/\b([MD]\d+)\b/g)].map(m => m[1])).filter(id => id !== current.id);
    };
    const dependencies = extractIds(depMatch?.[1] ?? current.prerequisites);
    const contractDependencies = contractDepMatch
      ? extractIds(contractDepMatch[1]).filter(id => !dependencies.includes(id))
      : unique(mockDeps.get(current.id) ?? []).filter(id => id !== current.id && !dependencies.includes(id));

    const modCriteria = [];
    for (const line of current.lines) {
      const m = line.match(/^\s*[-*•]?\s*(AC-0*[1-9]\d*|R[1-9]\d*)(?=[\s:：·.．、–—|｜-])[\s:：·.．、–—|｜-]*(.+)$/);
      if (!m) continue;
      const normalizedId = m[1].startsWith('AC-')
        ? 'AC-' + m[1].slice(3).padStart(2, '0')
        : m[1];
      modCriteria.push(normalizedId);
      const found = acceptanceCriteria.find(item => item.id === normalizedId);
      if (found && !found.moduleId) found.moduleId = current.id;
    }

    // 推断角色与建议写范围（避免不同模块写冲突）
    const lowerBody = (current.title + ' ' + body).toLowerCase();
    let kind = 'backend';
    if (/页面|前端|工作台|按钮|像素|视口|ui|视图|浏览器/.test(lowerBody) && !/端到端|发布判定|verify\(/.test(lowerBody)) {
      kind = 'frontend';
    } else if (/端到端|自动化验收|集成验收|验收测试|发布判定|verify\(|e2e/.test(lowerBody)) {
      kind = 'verification';
    }

    const slug = current.id.toLowerCase();
    const writeScopes =
      kind === 'frontend'
        ? [`src/ui/${slug}`, 'public']
        : kind === 'verification'
          ? [`src/modules/${slug}`, `tests/e2e/${slug}`]
          : [`src/modules/${slug}`];

    modules.push({
      id: current.id,
      title: current.title,
      kind,
      description: body,
      apis,
      functions: unique(functions.map(f => f.signature)),
      dependencies,
      contractDependencies,
      acceptanceIds: unique(modCriteria),
      writeScopes,
    });
    current = null;
  }

  for (const line of lines) {
    const match = line.match(moduleHeadingRegex);
    if (match) {
      flushModule();
      const [title, prerequisites] = match[2].split(/[|｜]\s*(?:交付)?前置\s*[：:]?\s*/);
      current = { id: match[1].trim(), title: title.trim(), prerequisites, lines: [] };
    } else if (current && /^##\s+/.test(line)) {
      flushModule();
    } else if (current) {
      current.lines.push(line);
    }
  }
  flushModule();

  // 兜底：若规格未使用 ### M1 风格标题，则按 ## 段落提取通用模块
  if (!modules.length) {
    const sections = text.split(/^##\s+/m).slice(1);
    sections.forEach((sec, idx) => {
      const [head, ...rest] = sec.split('\n');
      const body = rest.join('\n').trim();
      if (!head || body.length < 10) return;
      const id = `M${idx + 1}`;
      const apis = [...body.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_./{}:-]+)/g)]
        .map(m => ({ method: m[1], path: m[2] }));
      modules.push({
        id,
        title: head.trim(),
        kind: /页面|前端|ui|界面/i.test(head + body) ? 'frontend' : 'backend',
        description: body,
        apis,
        functions: [],
        dependencies: idx > 0 ? [`M${idx}`] : [],
        contractDependencies: [],
        acceptanceIds: [],
        writeScopes: [`src/modules/${id.toLowerCase()}`],
      });
    });
  }

  // 4. 提取全局 API、状态机、错误码、数据模型与时间/货币约束
  const allApis = modules.flatMap(m => m.apis.map(a => ({ ...a, moduleId: m.id })));
  const stateMachines = [];
  for (const m of text.matchAll(/([A-Z][A-Z0-9_]{2,}(?:\s*(?:→|->)\s*[A-Z][A-Z0-9_]{2,})+)/g)) {
    const states = m[1].split(/\s*(?:→|->)\s*/).map(s => s.trim());
    stateMachines.push({ raw: m[1], states });
  }
  const extraStates = unique([...text.matchAll(/\b([A-Z]{3,}(?:_[A-Z0-9]+)*)\b/g)].map(m => m[1]))
    .filter(token => !['HTTP', 'UTC', 'POST', 'GET', 'PUT', 'PATCH', 'DELETE', 'JSON', 'HTML', 'CSS', 'API', 'P95'].includes(token)
      && !/^AC$|^RET$|^SPEC$/.test(token));

  const httpErrorCodes = unique([...text.matchAll(/\b(400|401|402|403|404|409|422|429|500|502|503|504)\b/g)].map(m => Number(m[1])));

  const dataModels = [];
  for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9]+)\s*(?:包含|字段|属性)\s*([a-zA-Z0-9_、,，\s]+)/g)) {
    const fields = m[2]
      .split(/[、,，\s]+/)
      .map(s => s.replace(/[。.;；].*$/, '').trim())
      .filter(s => /^[a-z][a-zA-Z0-9_]{1,40}$/.test(s));
    if (fields.length) {
      dataModels.push({ name: m[1], fields: unique(fields) });
    }
  }

  for (const [,name,body] of text.matchAll(/\b([A-Z][A-Za-z0-9]+)\s*=\s*\{([a-zA-Z0-9_,，、 \t]+)\}/g)) {
    const fields = body.split(/[,，、]/).map(x=>x.trim());
    if(fields.every(f=>/^[a-z]\w*$/.test(f))) dataModels.push({name,fields:unique(fields)});
  }

  // 提取明确的时间与精度约束，避免开发与检验 Agent 对时间解析口径产生歧义
  const constraints = {
    utcMillis: /UTC.*毫秒|毫秒精度|ISO-?8601/i.test(text),
    epochMillis: /时间(?:均)?为\s*UTC\s*毫秒(?!精度)/i.test(text),
    integerCurrencyFen: /正整数分|amountFen|分/.test(text),
    optimisticLocking: /version|乐观锁|条件更新/.test(text),
    idempotency: /幂等|Idempotency-Key/i.test(text),
    dualViewport: /390.*1440|双视口/.test(text),
    hasPerformanceTarget: /P95|并发/.test(text),
  };

  // 5. 生成需求与验收标准测试矩阵
  const testMatrix = acceptanceCriteria.map(ac => {
    const mod = modules.find(m => m.id === ac.moduleId);
    const levels = [];
    if (/纯函数|边界|毫秒|未签收|不可退|校验/.test(ac.text)) levels.push('unit');
    if (/并发|409|404|401|403|接口|POST|GET|幂等|版本/.test(ac.text)) levels.push('api');
    if (/像素|滚动|按钮|页面|显示|点击|遮挡/.test(ac.text)) levels.push('visual', 'e2e');
    if (/模拟|端到端|全流程|注入|禁止发布|最终/.test(ac.text)) levels.push('integration', 'e2e');
    if (!levels.length) levels.push(mod?.kind === 'frontend' ? 'e2e' : 'unit');
    return {
      acId: ac.id,
      moduleId: ac.moduleId || modules[0]?.id || 'M1',
      criterion: ac.text,
      levels: unique(levels),
      status: 'not_executed',
      evidenceRefs: [],
    };
  });

  // 6. 构建模块依赖图
  const dependencyGraph = Object.fromEntries(
    modules.map(m => [m.id, { hard: [...m.dependencies], contract: [...m.contractDependencies] }]),
  );

  return {
    project,
    specId,
    specVersion,
    rawSpecHash: sha256(text),
    summary: lines.slice(1, 10).join('\n').trim(),
    modules,
    acceptanceCriteria,
    apis: allApis,
    stateMachines,
    domainConstants: extraStates,
    httpErrorCodes,
    dataModels,
    constraints,
    dependencyGraph,
    testMatrix,
  };
}

/**
 * 校验契约一致性（无循环依赖、无悬空模块引用、无重复 AC、若附带 JS/ESM 契约源码则做语法校验）。
 */
export function validateFrozenContract(contract) {
  const checks = [];
  const errors = [];

  if (!contract?.project || !Array.isArray(contract.modules) || !contract.modules.length) {
    errors.push('契约缺少项目名称或模块定义');
  }
  const byId = new Map((contract.modules ?? []).map(m => [m.id, m]));
  if (byId.size !== (contract.modules ?? []).length) {
    errors.push('存在重复的模块编号');
  }
  checks.push({ name: 'module_uniqueness', passed: byId.size === (contract.modules ?? []).length });

  // 悬空依赖 & 循环依赖检查
  let depOk = true;
  const visiting = new Set();
  const visited = new Set();
  function dfs(id) {
    if (!byId.has(id)) {
      errors.push(`模块依赖指向不存在的模块：${id}`);
      depOk = false;
      return;
    }
    if (visiting.has(id)) {
      errors.push(`检测到模块循环依赖：${id}`);
      depOk = false;
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id).dependencies ?? []) dfs(dep);
    visiting.delete(id);
    visited.add(id);
  }
  for (const mod of contract.modules ?? []) {
    dfs(mod.id);
    for (const cref of mod.contractDependencies ?? []) {
      if (!byId.has(cref)) {
        errors.push(`模块 ${mod.id} 的契约引用不存在：${cref}`);
        depOk = false;
      }
    }
  }
  checks.push({ name: 'dependency_acyclic_and_resolved', passed: depOk });

  // 验收标准覆盖检查
  const acIds = new Set((contract.acceptanceCriteria ?? []).map(a => a.id));
  const matrixIds = new Set((contract.testMatrix ?? []).map(t => t.acId));
  const acCovered = [...acIds].every(id => matrixIds.has(id));
  if (!acCovered) errors.push('存在未被测试矩阵覆盖的验收标准');
  checks.push({ name: 'acceptance_matrix_coverage', passed: acCovered });

  // 若包含共享契约代码文件，执行零副作用静态语法检查
  let codeSyntaxOk = true;
  if (Array.isArray(contract.contractFiles) && contract.contractFiles.length) {
    for (const file of contract.contractFiles) {
      if (/\.c?js$/i.test(file.path) && !/^\s*(?:import|export)\b/m.test(file.content)) {
        try {
          compileFunction(file.content.replace(/^#![^\n]*/, ''), ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file.path });
        } catch (err) {
          codeSyntaxOk = false;
          errors.push(`契约文件 ${file.path} 语法检查失败：${err.message}`);
        }
      }
    }
    checks.push({ name: 'contract_code_syntax', passed: codeSyntaxOk });
  }

  return {
    passed: errors.length === 0,
    checks,
    errors,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Wave 0：冻结公共契约，固化版本号、时间/异常口径规则、SHA-256 摘要与校验报告。
 */
export function freezeContract(parsedSpec, { contractFiles = [], technicalDecisions = [] } = {}) {
  const canonicalDecisions = [...technicalDecisions];
  if (parsedSpec.constraints?.utcMillis) {
    canonicalDecisions.push({
      id: 'TD-TIME-UTC-MS',
      rule: parsedSpec.constraints.epochMillis
        ? '对外时间戳使用 UTC 毫秒整数，未签收时 signedAt 为空。页面显示时间按规格格式化。'
        : '所有业务时间戳均采用严格 UTC ISO-8601 毫秒格式（YYYY-MM-DDTHH:mm:ss.sssZ）；null/undefined 表示未发生/未签收（业务原因码），非空但格式非法字符串抛出 INVALID_ARGUMENT，禁止混淆未签收与非法时间，且注释与正则实现必须一致。',
      basis: '规格要求时间均为 UTC 毫秒精度，区分业务未签收与调用方非法参数。',
    });
  }
  if (parsedSpec.constraints?.integerCurrencyFen) {
    canonicalDecisions.push({
      id: 'TD-MONEY-FEN',
      rule: '所有金额内部以正整数分（amountFen）存储与运算，前端展示时再格式化为两位小数元；禁止客户端传入或篡改退款金额。',
      basis: '规格要求金额为正整数分，退款以订单快照最终实付金额为准。',
    });
  }
  if (parsedSpec.constraints?.optimisticLocking) {
    canonicalDecisions.push({
      id: 'TD-OPTIMISTIC-LOCK',
      rule: 'version 从 1 开始，每次状态变更严格递增 1；并发写入使用条件更新，过期版本返回 HTTP 409。',
      basis: '规格要求并发操作基于 version 条件更新。',
    });
  }

  const body = {
    version: 1,
    status: 'frozen',
    project: parsedSpec.project,
    specId: parsedSpec.specId,
    specVersion: parsedSpec.specVersion,
    rawSpecHash: parsedSpec.rawSpecHash,
    modules: structuredClone(parsedSpec.modules),
    acceptanceCriteria: structuredClone(parsedSpec.acceptanceCriteria),
    apis: structuredClone(parsedSpec.apis),
    stateMachines: structuredClone(parsedSpec.stateMachines),
    domainConstants: [...parsedSpec.domainConstants],
    httpErrorCodes: [...parsedSpec.httpErrorCodes],
    dataModels: structuredClone(parsedSpec.dataModels),
    constraints: structuredClone(parsedSpec.constraints),
    dependencyGraph: structuredClone(parsedSpec.dependencyGraph),
    testMatrix: structuredClone(parsedSpec.testMatrix),
    technicalDecisions: canonicalDecisions,
    contractFiles: structuredClone(contractFiles),
    changeHistory: [],
  };

  const verification = validateFrozenContract(body);
  if (!verification.passed) {
    throw new Error('Wave 0 契约一致性校验未通过：' + verification.errors.join('；'));
  }

  const digest = sha256({
    version: body.version,
    modules: body.modules,
    apis: body.apis,
    stateMachines: body.stateMachines,
    httpErrorCodes: body.httpErrorCodes,
    dataModels: body.dataModels,
    technicalDecisions: body.technicalDecisions,
    contractFiles: body.contractFiles,
  });

  return Object.freeze({
    ...body,
    digest,
    verification,
    frozenAt: new Date().toISOString(),
  });
}

/**
 * 计算某模块变更时的传递影响范围（含硬依赖与契约依赖）。
 */
export function computeContractImpact(frozenContract, changedModuleIds) {
  const affected = new Set(changedModuleIds);
  const dependents = new Map(frozenContract.modules.map(m => [m.id, []]));
  for (const mod of frozenContract.modules) {
    for (const dep of [...(mod.dependencies ?? []), ...(mod.contractDependencies ?? [])]) {
      dependents.get(dep)?.push(mod.id);
    }
  }
  const queue = [...affected];
  while (queue.length) {
    const id = queue.shift();
    for (const child of dependents.get(id) ?? []) {
      if (!affected.has(child)) {
        affected.add(child);
        queue.push(child);
      }
    }
  }
  return [...affected];
}

/**
 * 契约变更流程：记录版本、原因与影响范围，禁止擅自删除业务验收标准，重新校验后生成新冻结版本。
 */
export function applyContractChange(frozenContract, { reason, actor = 'architect', changedModules = [], patch = {} }) {
  if (typeof reason !== 'string' || reason.trim().length < 5) {
    throw new Error('变更契约必须记录明确原因（不少于 5 字）');
  }
  if (patch.acceptanceCriteria) {
    const prevIds = new Set(frozenContract.acceptanceCriteria.map(a => a.id));
    const nextIds = new Set(patch.acceptanceCriteria.map(a => a.id));
    for (const id of prevIds) {
      if (!nextIds.has(id)) {
        throw new Error(`禁止擅自删除业务验收标准：${id}`);
      }
    }
  }

  const affectedModules = computeContractImpact(
    frozenContract,
    changedModules.length ? changedModules : frozenContract.modules.map(m => m.id),
  );
  const nextVersion = frozenContract.version + 1;
  const nextBody = {
    ...structuredClone(frozenContract),
    ...structuredClone(patch),
    version: nextVersion,
    status: 'frozen',
    changeHistory: [
      ...(frozenContract.changeHistory ?? []),
      {
        fromVersion: frozenContract.version,
        toVersion: nextVersion,
        previousDigest: frozenContract.digest,
        actor,
        reason: reason.trim(),
        changedModules: [...changedModules],
        affectedModules,
        changedAt: new Date().toISOString(),
      },
    ],
  };

  const verification = validateFrozenContract(nextBody);
  if (!verification.passed) {
    throw new Error('契约变更后一致性校验失败：' + verification.errors.join('；'));
  }
  const digest = sha256({
    version: nextBody.version,
    modules: nextBody.modules,
    apis: nextBody.apis,
    stateMachines: nextBody.stateMachines,
    httpErrorCodes: nextBody.httpErrorCodes,
    dataModels: nextBody.dataModels,
    technicalDecisions: nextBody.technicalDecisions,
    contractFiles: nextBody.contractFiles,
  });

  return {
    contract: Object.freeze({ ...nextBody, digest, verification, frozenAt: new Date().toISOString() }),
    affectedModules,
  };
}
