// Only propose small changes to generated sources. The orchestrator validates
// the proposal in a separate browser, then reruns the normal checks on disk.
function repairListRendering(source) {
  // A shared loading flag was captured by the newly rendered buttons.
  // Release it only after a successful read and before synchronous rendering.
  const load = /async function loadList\(\)\s*\{[^]*?\n  \}/g;
  const candidates = [...source.matchAll(load)];
  if (candidates.length !== 1) return source;
  const fn = candidates[0][0];
  if (!fn.includes('state.pending = true;') || !fn.includes('finally') ||
      !fn.includes('state.pending = false;') || !fn.includes("req('GET',") ||
      !source.includes('state.conflict || state.pending')) return source;
  const render = /(state\.items = Array\.isArray\(res\.data\) \? res\.data : \[\];\s*\n)([ \t]*)renderList\(state\.items\);/;
  if (!render.test(fn)) return source;
  let updated = source.replace(fn, () => fn.replace(render,
    '$1$2state.pending = false;\n$2renderList(state.items);'));

  // The old flag can accidentally be the only thing keeping empty receipts
  // locked. Bind validation to both actual fields without bypassing conflicts.
  const receipt = /^(\s*const (\w+) = document\.createElement\('button'\);[^\n]*?\.textContent = '核实成功';[^\n]*\n)([ \t]*)\2\.disabled = state\.conflict \|\| state\.pending;/gm;
  const hits = [...updated.matchAll(receipt)];
  if (hits.length === 1 && updated.includes("inp.dataset.field = field;") &&
      updated.includes("card.querySelector('[data-field=\"provider-ref\"]')") &&
      updated.includes("card.querySelector('[data-field=\"evidence-ref\"]')")) {
    updated = updated.replace(receipt, (_,start,button,indent) => start + [
      'const receiptInputs = [...card.querySelectorAll(\'input[data-field]\')];',
      'const syncReceipt = () => {',
      '  ' + button + '.disabled = state.conflict || state.pending || receiptInputs.length !== 2 || receiptInputs.some(field => !field.value.trim());',
      '};',
      'receiptInputs.forEach(field => field.addEventListener(\'input\', syncReceipt));',
      'syncReceipt();',
    ].map(line => indent + line).join('\n'));
  }
  return updated;
}

export function proposeRetRepair(files, pages) {
  const failed = pages.filter(p => p.pixels > 0 && !p.problems.length);
  const headings = failed.filter(p => p.path==='/apply' && p.titleRow);
  const selector = headings[0]?.titleRow;
  const rules = new Set();
  if (headings.length===2 && headings.every(p=>p.titleRow===selector) &&
      /^#[a-zA-Z][\w-]* > (div|header|h2):first-child$/.test(selector)) {
    rules.add(selector+' { min-height:26px; height:26px; }');
  }
  // Fix only a measured, repeated gap on both viewports. Never inject
  // arbitrary selectors, negative offsets or absolute positioning.
  for (const {path,spacing} of failed) {
    if (!spacing || !/^[.#][\w-]+ > [.#][\w-]+ \+ [.#][\w-]+$/.test(spacing.selector)) continue;
    const margin = spacing.margin + spacing.targetGap - spacing.gap;
    if (![0,8,16].includes(margin) || margin===spacing.margin) continue;
    const pair = failed.filter(p => p.path===path && p.spacing?.selector===spacing.selector &&
      p.spacing.targetGap===spacing.targetGap && p.spacing.gap===spacing.gap && p.spacing.margin===spacing.margin);
    if (pair.length===2) rules.add(spacing.selector+' { margin-top:'+margin+'px; }');
  }
  const patch = [];
  for (const {path,content} of files) {
    if (path==='public/styles.css') {
      const add = [...rules].filter(rule=>!content.includes(rule));
      if (add.length) patch.push({path,content:content.trimEnd()+'\n'+add.join('\n')+'\n'});
    }
    if (path==='public/app.js' && failed.filter(p=>p.path==='/warehouse' && p.lockedInspection).length===2) {
      const fixed = repairListRendering(content);
      if (fixed!==content) patch.push({path,content:fixed});
    }
  }
  return patch;
}

export function improvesViews(before, after) {
  const exact = p => p.pixels===0 && p.problems.length===0;
  return before.total===10 && after.total===10 && after.pages.length===10 &&
    after.passed > before.passed && before.pages.filter(exact).every(p =>
      after.pages.some(next => next.name===p.name && exact(next)));
}
