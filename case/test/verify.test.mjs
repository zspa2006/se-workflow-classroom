import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_SOURCE_DIR,
  EXPECTED_SIGNATURES,
  deriveRouterAcceptance,
  loadConfirmedSpec,
} from '../verify/spec-map.mjs';
import { findBrowserExecutable } from '../verify/browser.mjs';
import { applyPatchExact, prepareModeWorkspace } from '../verify/workspace.mjs';
import { DEFECT_PATCHES } from '../demo-defects/registry.mjs';

function makeBaselineTraceability(overrides = {}) {
  const base = [
    {
      tcId: 'TC-DISPLAY',
      requirements: ['AC-01'],
      verdict: 'passed',
      actual: 'PG-1 活动标题、时间与剩余名额与接口一致',
      evidencePaths: ['baseline/api.json', 'baseline/pg1-desktop.png'],
    },
    {
      tcId: 'TC-LAST-SEAT',
      requirements: ['AC-02'],
      verdict: 'passed',
      actual: '并发争抢仅 1 人 reserved，余量 0',
      evidencePaths: ['baseline/api.json'],
    },
    {
      tcId: 'TC-DUPLICATE',
      requirements: ['AC-03'],
      verdict: 'passed',
      actual: '重复报名返回 duplicate，记录数不变',
      evidencePaths: ['baseline/api.json', 'baseline/duplicate-desktop.png'],
    },
    {
      tcId: 'TC-FULL',
      requirements: ['AC-04'],
      verdict: 'passed',
      actual: '满员活动返回 full，按钮禁用且显示名额已满',
      evidencePaths: ['baseline/api.json', 'baseline/full-desktop.png'],
    },
    {
      tcId: 'TC-EXPORT',
      requirements: ['AC-05'],
      verdict: 'passed',
      actual: '导出含 UTF-8 BOM 与 2 条记录，非本活动组织者与学生均返回 403',
      evidencePaths: ['baseline/downloads/ACT-1001-registrations.csv'],
    },
    {
      tcId: 'TC-VIEWPORT',
      requirements: [],
      verdict: 'passed',
      actual: '桌面 1440×1000 与窄屏 390×844 均无水平溢出且点击成功',
      evidencePaths: ['baseline/pg1-desktop.png', 'baseline/pg1-narrow.png'],
    },
  ];
  return base.map(row => (overrides[row.tcId] ? { ...row, ...overrides[row.tcId] } : row));
}

test('EXPECTED_SIGNATURES 准确校验 baseline、defect-quota 与 defect-narrow，并捕获漏检、越界失败与签名漂移', () => {
  const baselineOk = EXPECTED_SIGNATURES.baseline.assertMatch({
    productVerdict: 'passed',
    traceability: makeBaselineTraceability(),
  });
  assert.equal(baselineOk.ok, true);
  assert.deepEqual(baselineOk.reasons, []);

  const baselineBadVerdict = EXPECTED_SIGNATURES.baseline.assertMatch({
    productVerdict: 'failed',
    traceability: makeBaselineTraceability(),
  });
  assert.equal(baselineBadVerdict.ok, false);
  assert.ok(baselineBadVerdict.reasons.length >= 1);

  const baselineExtraFail = EXPECTED_SIGNATURES.baseline.assertMatch({
    productVerdict: 'passed',
    traceability: makeBaselineTraceability({
      'TC-DISPLAY': { verdict: 'failed', symptom: '标题不一致' },
    }),
  });
  assert.equal(baselineExtraFail.ok, false);
  assert.match(baselineExtraFail.reasons.join('\n'), /TC-DISPLAY/);

  const quotaTrace = makeBaselineTraceability({
    'TC-LAST-SEAT': {
      verdict: 'failed',
      actual: '两人同时 reserved，余量 -1，名单 2 条',
      signature: { reservedCount: 2, remaining: -1, rosterCount: 2 },
      fault: { task: 'D1-T1', file: 'modules/activity/quota-store.mjs', symbol: 'reserve()' },
    },
    'TC-FULL': {
      verdict: 'failed',
      actual: '满员后仍返回 201/reserved，余量 -1，名单增至 3 条',
      signature: { status: 201, result: 'reserved', remaining: -1, rosterCount: 3 },
      fault: { task: 'D1-T1', file: 'modules/activity/quota-store.mjs', symbol: 'reserve()' },
    },
  });
  assert.equal(
    EXPECTED_SIGNATURES['defect-quota'].assertMatch({ productVerdict: 'failed', traceability: quotaTrace }).ok,
    true
  );

  // 漏检（例如 TC-FULL 未失败）
  const quotaMissing = EXPECTED_SIGNATURES['defect-quota'].assertMatch({
    productVerdict: 'failed',
    traceability: makeBaselineTraceability({
      'TC-LAST-SEAT': {
        verdict: 'failed',
        signature: { reservedCount: 2, remaining: -1, rosterCount: 2 },
        fault: { file: 'modules/activity/quota-store.mjs' },
      },
    }),
  });
  assert.equal(quotaMissing.ok, false);
  assert.match(quotaMissing.reasons.join('\n'), /TC-FULL/);

  // 计划外失败（例如 TC-DUPLICATE 也失败）
  const quotaExtra = EXPECTED_SIGNATURES['defect-quota'].assertMatch({
    productVerdict: 'failed',
    traceability: [
      ...quotaTrace.filter(r => r.tcId !== 'TC-DUPLICATE'),
      { tcId: 'TC-DUPLICATE', requirements: ['AC-03'], verdict: 'failed', actual: '意外失败' },
    ],
  });
  assert.equal(quotaExtra.ok, false);
  assert.match(quotaExtra.reasons.join('\n'), /TC-DUPLICATE/);

  // 错误签名（例如 remaining 仍为 0）
  const quotaWrongSig = EXPECTED_SIGNATURES['defect-quota'].assertMatch({
    productVerdict: 'failed',
    traceability: makeBaselineTraceability({
      'TC-LAST-SEAT': {
        verdict: 'failed',
        signature: { reservedCount: 2, remaining: 0, rosterCount: 2 },
        fault: { file: 'modules/activity/quota-store.mjs' },
      },
      'TC-FULL': {
        verdict: 'failed',
        signature: { status: 201, result: 'reserved', remaining: -1, rosterCount: 3 },
        fault: { file: 'modules/activity/quota-store.mjs' },
      },
    }),
  });
  assert.equal(quotaWrongSig.ok, false);
  assert.match(quotaWrongSig.reasons.join('\n'), /TC-LAST-SEAT 缺陷签名不匹配/);

  // 错误故障文件定位
  const quotaWrongFault = EXPECTED_SIGNATURES['defect-quota'].assertMatch({
    productVerdict: 'failed',
    traceability: makeBaselineTraceability({
      'TC-LAST-SEAT': {
        verdict: 'failed',
        signature: { reservedCount: 2, remaining: -1, rosterCount: 2 },
        fault: { file: 'modules/registration/registration-service.mjs' },
      },
      'TC-FULL': {
        verdict: 'failed',
        signature: { status: 201, result: 'reserved', remaining: -1, rosterCount: 3 },
        fault: { file: 'modules/activity/quota-store.mjs' },
      },
    }),
  });
  assert.equal(quotaWrongFault.ok, false);
  assert.match(quotaWrongFault.reasons.join('\n'), /quota-store\.mjs/);

  const narrowTrace = makeBaselineTraceability({
    'TC-VIEWPORT': {
      verdict: 'failed',
      actual: '390×844 下按钮中心命中 .registration-actions::after，点击后无报名请求',
      signature: { narrowOccluded: true, desktopPassed: true, narrowRequestCount: 0 },
      fault: { task: 'D2-T3', file: 'public/registration.css', selector: '.registration-actions::after' },
    },
  });
  assert.equal(
    EXPECTED_SIGNATURES['defect-narrow'].assertMatch({ productVerdict: 'failed', traceability: narrowTrace }).ok,
    true
  );

  // 漏检（窄屏未失败）
  const narrowMissing = EXPECTED_SIGNATURES['defect-narrow'].assertMatch({
    productVerdict: 'passed',
    traceability: makeBaselineTraceability(),
  });
  assert.equal(narrowMissing.ok, false);
  assert.match(narrowMissing.reasons.join('\n'), /TC-VIEWPORT/);

  // 计划外失败
  const narrowExtra = EXPECTED_SIGNATURES['defect-narrow'].assertMatch({
    productVerdict: 'failed',
    traceability: [
      ...narrowTrace.filter(r => r.tcId !== 'TC-EXPORT'),
      { tcId: 'TC-EXPORT', requirements: ['AC-05'], verdict: 'failed', actual: '导出失败' },
    ],
  });
  assert.equal(narrowExtra.ok, false);
  assert.match(narrowExtra.reasons.join('\n'), /TC-EXPORT/);

  // 错误签名（desktopPassed 为 false 或发出了请求）
  const narrowWrongSig = EXPECTED_SIGNATURES['defect-narrow'].assertMatch({
    productVerdict: 'failed',
    traceability: makeBaselineTraceability({
      'TC-VIEWPORT': {
        verdict: 'failed',
        signature: { narrowOccluded: true, desktopPassed: false, narrowRequestCount: 1 },
        fault: { file: 'public/registration.css' },
      },
    }),
  });
  assert.equal(narrowWrongSig.ok, false);
  assert.match(narrowWrongSig.reasons.join('\n'), /TC-VIEWPORT 窄屏遮挡签名不匹配/);
});

test('deriveRouterAcceptance 使用 campus.confirmed.json 原文按模块映射，并暂缓缺测模块', async () => {
  const spec = await loadConfirmedSpec();
  const fullTrace = makeBaselineTraceability({
    'TC-LAST-SEAT': { verdict: 'failed', actual: '余量 -1' },
    'TC-FULL': { verdict: 'failed', actual: '满员仍写入' },
  });
  const mapped = deriveRouterAcceptance(spec, fullTrace);
  assert.deepEqual(mapped.incomplete, {});
  assert.deepEqual(Object.keys(mapped.modules).sort(), ['D1', 'D2']);

  for (const mod of spec.modules) {
    const entries = mapped.modules[mod.id];
    assert.equal(entries.length, mod.acceptance.length);
    assert.deepEqual(entries.map(item => item.criterion), mod.acceptance);
    for (const item of entries) {
      assert.ok(item.result === 'passed' || item.result === 'failed');
      assert.equal(typeof item.evidence, 'string');
      assert.ok(item.evidence.trim().length > 0);
    }
  }
  assert.equal(mapped.modules.D1[0].result, 'passed');
  assert.equal(mapped.modules.D1[1].result, 'failed');
  assert.equal(mapped.modules.D2[0].result, 'passed');
  assert.equal(mapped.modules.D2[1].result, 'failed');
  assert.equal(mapped.modules.D2[2].result, 'passed');

  // 缺测或 not_run 时应暂缓生成对应模块，完整模块仍正常生成
  const partialTrace = makeBaselineTraceability({
    'TC-LAST-SEAT': { verdict: 'not_run', actual: '未执行' },
  }).filter(row => row.tcId !== 'TC-EXPORT');
  const partial = deriveRouterAcceptance(spec, partialTrace);
  assert.equal(partial.modules.D1, undefined);
  assert.equal(partial.modules.D2, undefined);
  assert.match(partial.incomplete.D1, /AC-02/);
  assert.match(partial.incomplete.D2, /AC-05/);

  const d1MissingOnly = makeBaselineTraceability().filter(row => row.tcId !== 'TC-DISPLAY');
  const d1Withheld = deriveRouterAcceptance(spec, d1MissingOnly);
  assert.equal(d1Withheld.modules.D1, undefined);
  assert.match(d1Withheld.incomplete.D1, /AC-01/);
  assert.equal(d1Withheld.modules.D2.length, 3);
});

test('findBrowserExecutable({ simulateMissing: true }) 抛出 E_BROWSER_NOT_FOUND 并列出探测路径与修复办法', () => {
  assert.throws(
    () => findBrowserExecutable({ simulateMissing: true }),
    error => {
      assert.equal(error.code, 'E_BROWSER_NOT_FOUND');
      assert.ok(Array.isArray(error.probed) && error.probed.length >= 6);
      assert.ok(error.probed.every(item => item.exists === false));
      assert.ok(error.probed.some(item => item.path.toLowerCase().includes('msedge.exe')));
      assert.ok(error.probed.some(item => item.path.toLowerCase().includes('chrome.exe')));
      assert.match(error.message, /msedge\.exe/i);
      assert.match(error.message, /修复办法/);
      assert.match(error.message, /--browser-path|VERIFY_BROWSER_PATH/);
      return true;
    }
  );

  const customPath = 'C:\\NonExistent\\VerifyBrowser\\msedge.exe';
  assert.throws(
    () => findBrowserExecutable({ explicitPath: customPath, simulateMissing: true }),
    error => {
      assert.equal(error.code, 'E_BROWSER_NOT_FOUND');
      assert.ok(error.probed.some(item => item.path === customPath && item.exists === false));
      assert.match(error.message, /--browser-path/);
      assert.match(error.message, /修复办法/);
      return true;
    }
  );
});

test('补丁基线片段匹配：精确单次命中成功，缺失/漂移/重复片段抛出 E_PATCH_DRIFT', async () => {
  // 1) 真实基线文件与 DEFECT_PATCHES 精确单次匹配
  for (const mode of ['defect-quota', 'defect-narrow']) {
    for (const patch of DEFECT_PATCHES[mode]) {
      const source = await readFile(join(APP_SOURCE_DIR, patch.relativePath), 'utf8');
      const patched = applyPatchExact(source, patch);
      assert.notEqual(patched, source);
      assert.ok(patched.includes(patch.patchedSnippet));
      assert.equal(patched.indexOf(patch.patchedSnippet), patched.lastIndexOf(patch.patchedSnippet));
    }
  }

  // 2) 含 $& / $1 等特殊替换字符时也应按字面量替换，不被 String.replace 解释
  const exactOut = applyPatchExact('before\nTARGET_LINE\nafter\n', {
    relativePath: 'sample.js',
    expectedSnippet: 'TARGET_LINE',
    patchedSnippet: 'REPLACED_$$_$&_LINE',
  });
  assert.equal(exactOut, 'before\nREPLACED_$$_$&_LINE\nafter\n');

  // 3) 缺失或发生版本漂移时抛 E_PATCH_DRIFT（matchCount === 0）
  assert.throws(
    () => applyPatchExact('const a = 1;\n', {
      relativePath: 'modules/activity/quota-store.mjs',
      expectedSnippet: 'if (row.reserved.size >= row.capacity)',
      patchedSnippet: 'if (row.reserved.size > row.capacity)',
    }),
    error => {
      assert.equal(error.code, 'E_PATCH_DRIFT');
      assert.equal(error.matchCount, 0);
      assert.match(error.message, /漂移|未找到匹配/);
      assert.match(error.message, /quota-store\.mjs/);
      return true;
    }
  );

  // 4) 重复片段（超过 1 处命中）时抛 E_PATCH_DRIFT（matchCount === 2）
  assert.throws(
    () => applyPatchExact('dup();\nother();\ndup();\n', {
      relativePath: 'public/registration.css',
      expectedSnippet: 'dup();',
      patchedSnippet: 'fixed();',
    }),
    error => {
      assert.equal(error.code, 'E_PATCH_DRIFT');
      assert.equal(error.matchCount, 2);
      assert.match(error.message, /不唯一|2 处/);
      assert.match(error.message, /registration\.css/);
      return true;
    }
  );

  // 5) prepareModeWorkspace 遇到目标文件缺失或漂移时拒绝运行并自动清理临时工作区
  const tempWorkRoot = await mkdtemp(join(tmpdir(), 'verify-patch-test-'));
  try {
    await assert.rejects(
      () => prepareModeWorkspace({
        runId: 'drift-check',
        mode: 'defect-quota',
        workRoot: tempWorkRoot,
        patches: [{
          relativePath: 'modules/activity/quota-store.mjs',
          expectedSnippet: 'NON_EXISTENT_BASELINE_SNIPPET',
          patchedSnippet: 'ANYTHING',
        }],
      }),
      error => {
        assert.equal(error.code, 'E_PATCH_DRIFT');
        return true;
      }
    );
    assert.equal(existsSync(join(tempWorkRoot, 'drift-check', 'defect-quota')), false);
  } finally {
    await rm(tempWorkRoot, { recursive: true, force: true });
  }
});
