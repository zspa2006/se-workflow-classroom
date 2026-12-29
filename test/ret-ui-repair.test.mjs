import assert from 'node:assert/strict';
import test from 'node:test';
import { improvesViews, proposeRetRepair } from '../lib/orchestration/ret-ui-repair.mjs';

const css = {path:'public/styles.css',content:'.card{padding:16px}'};
const template = {path:'/apply',titleRow:'#apply-card > div:first-child',pixels:41,problems:[]};
const gap = {path:'/review',pixels:82,problems:[],spacing:{
  selector:'.card > .fields + .group',gap:0,targetGap:16,margin:0,
}};

test('两视口均测出金额行溢出、空提示和卡片间距错误时，只预检响应式 CSS', () => {
  const pages = [[390,844],[1440,900]].map(size=>({
    path:'/warehouse',size,pixels:100,problems:['布局或命中异常'],clipped:['row'],misses:[],
    boxIssues:['missingCardInset','incorrectCardGap','emptyStatus','shortStatusTag','shortStatusRow','unalignedStatus','shortAmountRow','wrappedAmount'],
  }));
  const patch = proposeRetRepair([css,{path:'public/app.js',content:'unchanged'}],pages);
  assert.deepEqual(patch.map(f=>f.path),['public/styles.css']);
  assert.match(patch[0].content,/\.row:has\(> \.amount\) \{ height:auto/);
  assert.match(patch[0].content,/\.row > \.amount \{ flex:0 1 auto/);
  assert.match(patch[0].content,/\.card p\.msg:empty \{ display:none/);
  assert.match(patch[0].content,/\.card-head > \.tag \{ height:auto; min-height:30px/);
  assert.match(patch[0].content,/\.card-head:has\(> \.tag:not\(\[hidden\]\)\)/);
  assert.match(patch[0].content,/align-items:center/);
  assert.match(patch[0].content,/padding:24px;[^]*max-width:767px[^]*padding:16px/);
  assert.match(patch[0].content,/row-gap:16px/);
  assert.deepEqual(proposeRetRepair(patch,pages),[]);
  for (const change of [{size:[390,844]}, {path:'/apply'}, {boxIssues:[]}, {problems:['未就绪']},
    {overflow:true}, {misses:['submit']}, {pixels:0}]) {
    assert.deepEqual(proposeRetRepair([css],[pages[0],{...pages[1],...change}]),[]);
  }
});

test('只有实测到的偏差才进入候选样式，忽略任意页面提供的 CSS', () => {
  const pages = [390,1440].map(width=>({...gap,spacing:null,size:[width,900],
    boxIssues:['emptyStatus','} body {color:red;']}));
  const [result]=proposeRetRepair([css],pages);
  assert.equal(result.content,css.content+'\n.card p.msg:empty { display:none; }\n');
});

test('识别两视口相同的标题和分组偏差，重复处理不追加规则', () => {
  const inputs = [css,{path:'public/index.html',content:'<main></main>'},{path:'src/ui/m5/app.test.mjs',content:'never change'}];
  const pages = [template,template,gap,gap];
  const result = proposeRetRepair(inputs,pages);
  assert.deepEqual(result.map(f=>f.path),[css.path]);
  assert.match(result[0].content,/#apply-card > div:first-child .*26px/);
  assert.match(result[0].content,/\.fields \+ \.group .*margin-top:16px/);
  assert.deepEqual(proposeRetRepair(result,pages),[]);
  assert.equal(css.content,'.card{padding:16px}');
});

test('不处理单视口、矛盾测量、选择器注入、负边距或读取失败', () => {
  for (const pages of [[template],[template,{...template,titleRow:'#apply-card > header:first-child'}],
    [template,{...template,problems:['未就绪']}],[gap,{...gap,spacing:{...gap.spacing,gap:8}}]]) {
    assert.deepEqual(proposeRetRepair([css],pages),[]);
  }
  for(const invalid of [{...template,titleRow:'#x{}body{visibility:hidden}'},
    {...gap,spacing:{...gap.spacing,selector:'body *'}},{...gap,spacing:{...gap.spacing,gap:30}}]) {
    assert.deepEqual(proposeRetRepair([css],[invalid,invalid]),[]);
  }
});

test('仓库加载时禁用只修复明确的同步渲染代码，保留冲突与两项回执校验', () => {
  const source = [
    '  async function loadList() {',
    '    state.pending = true;',
    '    try {',
    "      const res = await req('GET', url);",
    '      state.items = Array.isArray(res.data) ? res.data : [];',
    '      renderList(state.items);',
    '    } finally {state.pending = false;}',
    '  }',
    '  inp.dataset.field = field;',
    "  const ok = document.createElement('button'); ok.textContent = '核实成功';",
    '  ok.disabled = state.conflict || state.pending;',
    '  const a = card.querySelector(\'[data-field="provider-ref"]\');',
    '  const b = card.querySelector(\'[data-field="evidence-ref"]\');',
  ].join('\n');
  const file = {path:'public/app.js',content:source};
  const view = {path:'/warehouse',lockedInspection:true,pixels:800,problems:[]};
  const pair = [view,view];
  const result = proposeRetRepair([file],pair);
  assert.equal(result.length,1);
  assert.match(result[0].content,/state\.pending = false;\s*renderList/);
  assert.match(result[0].content,/ok.disabled = state.conflict \|\| state.pending \|\| receiptInputs.length !== 2/);
  assert.match(result[0].content,/addEventListener\('input', syncReceipt\)/);
  assert.deepEqual(proposeRetRepair(result,pair),[]);
  assert.deepEqual(proposeRetRepair([file],[view]),[]);
  assert.deepEqual(proposeRetRepair([{...file,content:source.replace('renderList','alternateRender')}],pair),[]);
});

test('预检必须提升通过数且保住已通过的所有页面，仍需实测全部十张', () => {
  const result = names => ({total:10,passed:names.length,pages:Array.from({length:10},(_,name)=>({
    name,pixels:names.includes(name)?0:9,problems:[],
  }))});
  const before = result([1,2]);
  assert.ok(improvesViews(before,result([1,2,3])));
  assert.ok(!improvesViews(before,before));
  assert.ok(!improvesViews(before,result([2,3,4])));
  const incomplete = result([1,2,3]);
  incomplete.pages.pop();
  assert.ok(!improvesViews(before,incomplete));
});
