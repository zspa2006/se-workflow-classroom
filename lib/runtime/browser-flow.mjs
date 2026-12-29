import { basename, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseLoadTarget } from './load-check.mjs';
import { loadContract, responseIdentity } from './load-evidence.mjs';
import { runBrowserVisualSuite } from './verification-runner.mjs';
import { hasReturnBaseline } from '../orchestration/generation-rules.mjs';

// Actions are data. The model cannot supply script, navigate, call APIs directly,
// inject HTML, or replace a browser observation with a boolean.
export function browserRequirements(spec, apis) {
  const display = /页面显示\s*[“"「]?([0-9]+(?:\.[0-9]+)?)/.exec(spec)?.[1];
  const flow = Boolean(apis.length && (display || /(?:端到端|全流程|模拟)[^\n。]*页面(?:显示|展示)/.test(spec)));
  return { flow, display, inject: /(?:注入|模拟)[^\n。]*(?:遮挡|遮住)/.test(spec) };
}

export function browserFlowRule(spec, apis) {
  if (!browserRequirements(spec, apis).flow) return '';
  return [
    '另写 tests/browser-flow.json 作为真实浏览器操作计划，按已实现的选择器和演示数据填写。格式 {"ready":"#form:enabled","desktop":[{"click":"#submit"},{"expect":"#state","text":"已提交"},{"capture":"#recordId"}],"mobile":[{"set":"#recordId","value":"{{id}}"},{"click":"#lookup"},{"expect":"#result","text":"最终显示文本"}]}。',
    'ready 必须只在初始数据已加载、表单可操作时匹配。每步仅用一种操作。set 只设置可见输入框或选择框并触发 input/change，click 真实点击，expect 等待可见文本，capture 从元素的值或文本读取刚创建的主键。capture 后可在选择器和 expect.text 中使用 {{id}}，set.value 取主键时只填 {{id}}。',
    '桌面完成规格的业务主流程，切换实际角色、填写必要依据、操作同一记录，使用所有规格路由，异步操作之间用 expect 等待明确状态。窄屏使用 {{id}} 查询同一记录，不再创建或重复提交。两组都必须断言最终页面值。不得写脚本、模拟点击结果或编造 HTTP 状态。',
  ].join('\n');
}

export function missingAccessChecks(spec, coverage) {
  const actual = new Set(coverage.flatMap(r => r.statuses));
  const checks = [
    [401, /(?:未登录|未认证|缺少身份|无身份)[^，。；\n]{0,25}\b401\b/],
    [403, /(?:角色不符|无权限|权限不足|角色错误)[^，。；\n]{0,25}\b403\b/],
    [404, /(?:他人|跨买家|跨[^\s，。]{1,8}访问|越权|其他用户)[^，。；\n]{0,30}\b404\b/],
  ];
  return coverage.length ? checks.filter(([code, pattern]) => pattern.test(spec) && !actual.has(code)).map(([code]) => code) : [];
}

function matches(path, actual, id) {
  const tokens = path.split('/'), parts = actual.split('/');
  return tokens.length === parts.length && tokens.every((token, i) => {
    if (!/^(?:\{[^{}]+\}|:[\w-]+)$/.test(token)) return parts[i] === token;
    return parts[i] && decodeURIComponent(parts[i]) === id;
  });
}

export function stepDiagnostic({ mobile, index, type, selector, expected, target, error }) {
  const fields = [mobile ? '窄屏 390' : '桌面 1440', '浏览器第 ' + (index + 1) + ' 步 ' + type + ' ' + selector + ' 失败', error];
  if (type === 'expect') fields.push('期望可见文本 ' + JSON.stringify(expected));
  if (target) {
    fields.push('实际目标 ' + JSON.stringify(target));
    if (target.count === 0) fields.push('找不到元素，核对渲染条件、父元素和实际选择器');
    else if (!target.visible) fields.push('首个匹配项不可见，核对角色、视图与异步切换');
    else if (target.disabled) fields.push('控件禁用，核对前置输入和锁定状态');
  }
  return fields.join('，');
}

// Supplemental reads must use actual visible query controls. A selector name
// such as "#listDelete" is not proof that the operation is read-only.
export function queueReadSteps(plan) {
  const steps = plan?.mobile;
  if (!Array.isArray(steps) || !steps.length || steps.length > 60) return null;
  for (const step of steps) {
    if (!step || Object.hasOwn(step,'capture')) return null;
    const keys = ['set','click','expect'].filter(k => Object.hasOwn(step,k));
    if (keys.length !== 1 || typeof step[keys[0]] !== 'string' || !step[keys[0]].trim()) return null;
    if (step.set && typeof step.value !== 'string') return null;
    if (step.expect && (typeof step.text !== 'string' || !step.text.trim())) return null;
  }
  const id = steps.findIndex(s => s.set && s.value === '{{id}}');
  const query = group => group.some((s,i) => s.click && group.slice(i+1).some(next => next.expect));
  return id > 0 && query(steps.slice(0,id)) && query(steps.slice(id+1)) ? steps : null;
}

// Captured IDs are data, not selectors. Escape punctuation and leading digits
// as CSS code points, keeping the literal value for text assertions.
export function expandStepId(template, id, selector = false) {
  if (typeof template !== 'string' || !template.includes('{{id}}')) return template;
  if (typeof id !== 'string' || !id.trim()) throw new Error('尚未捕获主键，不能使用 {{id}}');
  const value = selector ? Array.from(id, (ch, i) =>
    /[A-Za-z_]/.test(ch) || (i && /[0-9-]/.test(ch)) ? ch : '\\' + ch.codePointAt(0).toString(16) + ' '
  ).join('') : id;
  return template.replaceAll('{{id}}', () => value);
}

// A query may return the same status as the previous screen. Wait for its
// request, any chained reads and the next paint before using the controls.
async function waitForReturnUpdates(page, offset) {
  const deadline = Date.now() + 3000;
  let previous = -1;
  do {
    await page.evaluate('new Promise(done => {setTimeout(() => done(false), 120);requestAnimationFrame(() => requestAnimationFrame(() => done(true)));})');
    const {requests,responses} = page.getTelemetry();
    const recent = requests.slice(offset).filter(r => r.pathname.startsWith('/v1/returns'));
    if (!recent.length) return;
    if (previous === recent.length && recent.every(req => responses.some(r => r.requestId === req.requestId))) return;
    previous = recent.length;
  } while (Date.now() < deadline);
  throw new Error('退货操作的关联请求没有全部返回');
}

async function runSteps(page, steps, context, mobile, display, queueReplay = false) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 60) throw new Error('桌面和窄屏各需 1–60 个操作');
  let clicks = 0, checks = 0, usedId = false;
  for (const [index, step] of steps.entries()) {
    const keys = ['click','set','capture','expect'].filter(k => Object.hasOwn(step,k));
    const type = keys[0], selector = expandStepId(step[type], context.id, true);
    const expected = expandStepId(step.text, context.id);
    if (keys.length !== 1 || typeof selector !== 'string' || !selector.trim()) throw new Error('无效浏览器步骤 ' + (index+1));
    const el = 'document.querySelector(' + JSON.stringify(selector) + ')';
    const visible = el + '?.getClientRects().length && getComputedStyle(' + el + ').visibility !== "hidden"';
    // A button's value is its submission payload. Its visible label is innerText.
    const content = '((e) => (e.matches("input,select,textarea") ? e.value : e.innerText ?? "").trim())(' + el + ')';
    try {
      if (type === 'expect') {
        if (typeof step.text !== 'string' || !step.text.trim()) throw new Error('缺少要验证的文本');
        await page.waitFor(visible + ' && ' + content + '.includes(' + JSON.stringify(expected) + ')');
        checks++;
      } else if (type === 'capture') {
        if (mobile || context.id || !clicks) throw new Error('仅允许在桌面提交后读取一次主键');
        await page.waitFor(visible + ' && ' + content + '.length');
        context.id = await page.evaluate(content);
      } else {
        await page.waitFor(visible + ' && !' + el + '.disabled');
        if (type === 'set') {
          if (typeof step.value !== 'string') throw new Error('set 需要字符串 value');
          const byId = step.value === '{{id}}';
          if (byId && !context.id) throw new Error('尚未捕获主键');
          usedId ||= byId;
          await page.evaluate('(() => { const e=' + el + ';' +
            'if(!e.matches("select,input:not([type=hidden]),textarea") || e.readOnly) throw Error("控件不可编辑");' +
            'e.value=' + JSON.stringify(byId ? context.id : step.value) + ';' +
            'for(const event of ["input","change"])e.dispatchEvent(new Event(event,{bubbles:true}));return true;})()');
        } else {
          const point = await page.evaluate('(() => { const e=' + el + ';' +
            'e.scrollIntoView({block:"center",behavior:"instant"});const r=e.getBoundingClientRect();' +
            'const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:e.contains(document.elementFromPoint(x,y)),label:e.innerText?.trim()};})()');
          if (!point.hit) throw new Error('点击位置被遮挡');
          if (queueReplay && !/^(查询列表|查询单号|查询详情|查询进度|查询|刷新列表|加载列表)$/.test(point.label)) {
            throw new Error('桌面补查仅允许点击可见的查询按钮');
          }
          const offset = page.getTelemetry().requests.length;
          await page.pointerClick(point.x, point.y);
          if (context.returns) await waitForReturnUpdates(page, offset);
          clicks++;
        }
      }
    } catch (err) {
      const recent = page.getTelemetry().responses.filter(r=>r.pathname.startsWith('/v1/'))
        .slice(-6).map(r=>[r.method,r.pathname,r.status].join(' '));
      const observed = await page.evaluate('document.body.innerText.slice(0,360)').catch(()=>null);
      const target = await page.evaluate('(() => {const n=' + el + '; if(!n)return {count:0};' +
        'const visible=!!(' + visible + ');return {count:document.querySelectorAll(' + JSON.stringify(selector) +
        ').length,visible,disabled:!!n.disabled,text:visible && !n.matches("input,textarea,select") ? n.innerText?.slice(0,130) : undefined};})()').catch(()=>null);
      throw new Error(stepDiagnostic({mobile,index,type,selector,expected,target,
        error:err.message.startsWith('等待页面') ? '等待可见控件或期望状态超时' : err.message}) +
        '，最近接口 ' + JSON.stringify(recent) + '，可见文字 ' + JSON.stringify(observed));
    }
  }
  if (!clicks || !checks || !context.id || (mobile && !usedId)) throw new Error('缺少真实点击、页面断言或跨视口主键');
  if (display && !await page.evaluate('document.body.innerText.includes(' + JSON.stringify(display) + ')')) {
    throw new Error('页面未显示规格要求的值 ' + display);
  }
  if (await page.evaluate('document.documentElement.scrollWidth > innerWidth + 1')) throw new Error('操作后页面横向溢出');
  return { clicks, checks };
}

// Cover a real, reachable button without invoking its handler. Restore in finally.
async function probeOcclusion(page, screenshot) {
  const blocked = await page.evaluate('(' + (() => {
    const b = [...document.querySelectorAll('button:enabled,input[type=submit]:enabled,[role=button]')]
      .find(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    if (!b) return false;
    const scroll = [scrollX, scrollY];
    b.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = b.getBoundingClientRect();
    const hit = () => document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
    if (!b.contains(hit())) return false;
    const cover = document.createElement('div');
    Object.assign(cover.style, { position:'fixed', zIndex:'2147483647', background:'#bf2448',
      left:r.x+'px', top:r.y+'px', width:r.width+'px', height:r.height+'px' });
    document.body.append(cover);
    window.__seRestoreProbe = () => {
      cover.remove();
      const ok = b.contains(hit());
      scrollTo({left:scroll[0],top:scroll[1],behavior:'instant'});
      delete window.__seRestoreProbe;
      return ok;
    };
    return hit() === cover;
  }).toString() + ')()');
  let restored;
  try {
    if (blocked) await page.captureScreenshot(screenshot, { fullPage:false });
  } finally {
    restored = await page.evaluate('window.__seRestoreProbe?.()');
  }
  if (!blocked || !restored) throw new Error('窄屏遮挡注入或移除后的点击复验失败');
  return {
    blocked: { width:390, buttonClickable:!blocked, occludedBy:'injected-overlay' },
    restored: { width:390, buttonClickable:restored, occludedBy:null },
  };
}

export async function verifyGeneratedUI({ executor, url, spec, apis, evidenceDir }) {
  const { flow, display, inject } = browserRequirements(spec, apis);
  let plan;
  if (flow) {
    try { plan = JSON.parse(await executor.readFileSafe('tests/browser-flow.json')); }
    catch { throw new Error('缺少或无法解析 tests/browser-flow.json，请提供完整浏览器操作计划'); }
    if (typeof plan?.ready !== 'string' || !plan.ready.trim()) throw new Error('浏览器操作计划缺少 ready 选择器');
  }
  const contract = flow && parseLoadTarget(spec)
    ? loadContract(spec, apis, JSON.parse(await executor.readFileSafe('tests/load-request.json'))) : null;
  const context = { returns:hasReturnBaseline(spec) };
  const injectionShot = join(evidenceDir, 'visual-occlusion.png');
  const result = await runBrowserVisualSuite({
    url, evidenceDir, publicFiles: await executor.listFiles('public'),
    waitForSelector: plan?.ready || 'body',
    viewports: flow ? [{ name:'desktop-1440', width:1440, height:900 },{ name:'mobile-390', width:390, height:844 }] : undefined,
    interactiveCheck: async (page, vp) => {
      const mobile = vp.width === 390;
      const outcome = { ok:true };
      if (mobile && inject) outcome.injection = await probeOcclusion(page, injectionShot);
      if (!flow) return outcome;
      const offset = page.getTelemetry().responses.length;
      const steps = mobile ? plan.mobile : plan.desktop;
      Object.assign(outcome, await runSteps(page, steps, context, mobile, display));
      // A list and its detail can show the same text while the final GET
      // is still in flight. Require the real response before checking coverage.
      const origin = new URL(url).origin;
      const responses = () => page.getTelemetry().responses.slice(offset).filter(r => new URL(r.url).origin === origin);
      const routes = apis.filter(a => !mobile || a.method === 'GET');
      // The mobile plan already has a read-only queue and detail check.
      // If the desktop plan omitted the queue, exercise the same controls on
      // desktop too. Never overwrite failed HTTP results or replay any POST.
      const isList = r => r.method === 'GET' && r.pathname === '/v1/returns';
      const reads = !mobile && hasReturnBaseline(spec) && queueReadSteps(plan);
      if (reads && routes.some(a => a.method === 'GET' && a.path === '/v1/returns') &&
          !responses().some(isList)) {
        const before = responses().length;
        outcome.queueRecheck = await runSteps(page, reads, context, false, display, true);
        if (responses().slice(before).some(r => !['GET','HEAD','OPTIONS'].includes(r.method))) {
          throw new Error('桌面补查列表时不允许写入');
        }
      }
      const pending = seen => routes.some(a => !seen.some(r =>
        r.method === a.method && matches(a.path, r.pathname, context.id) && r.status >= 200 && r.status < 300));
      let seen = responses();
      for (let i = 0; i < 40 && pending(seen); i++) {
        await wait(50);
        seen = responses();
      }
      if (mobile && seen.some(r => ['POST','PUT','PATCH','DELETE'].includes(r.method))) throw new Error('窄屏复核不应重复写入');
      outcome.routes = [];
      for (const { method, path } of routes) {
        const hits = seen.filter(r => r.method === method && matches(path, r.pathname, context.id) && r.status >= 200 && r.status < 300);
        if (!hits.length) {
          const observed = seen.filter(r => r.pathname.startsWith('/v1/')).slice(-10)
            .map(r => [r.method, r.pathname, r.status].join(' '));
          throw new Error('浏览器未成功调用同一记录的 ' + method + ' ' + path +
            '，视口 ' + vp.width + '，操作期间实际响应 ' + JSON.stringify(observed) +
            '。请在该视口主动调用接口，等待新视图特有的可见元素，避免旧视图同名文本提前满足断言。');
        }
        if (method === 'POST' && hits.length > 1) throw new Error('浏览器重复提交 ' + path);
        if (!mobile && method === 'POST' && path === contract?.path && contract.idPath) {
          const hit = hits[0];
          const packet = await page.browserConn.send('Network.getResponseBody', {requestId:hit.requestId}, page.sessionId);
          const raw = packet.base64Encoded ? Buffer.from(packet.body,'base64').toString('utf8') : packet.body;
          const id = responseIdentity(raw, contract.idPath);
          if (contract.status && hit.status !== contract.status) throw new Error('创建响应状态码不一致，期望 HTTP ' + contract.status + '，实际 ' + hit.status);
          if (String(id) !== context.id) throw new Error('页面记录与创建响应不一致，capture 只能读取纯主键。' +
            (context.id.includes(String(id)) ? '选中元素含额外标签，请改用只含单号的可见输入框或独立文本节点所在元素。' : '请等待真实创建完成，核对单号回填和选择器。'));
          outcome.createdIdMatched = true;
        }
        outcome.routes.push({ method, path, statuses:hits.map(r => r.status) });
      }
      await page.evaluate('scrollTo({top:0,behavior:"instant"});true');
      return outcome;
    },
  });
  if (result.viewports.some(v => v.interactiveResult?.injection?.restored)) result.screenshots.push(injectionShot);
  if (result.status === 'passed') {
    const evidence = {
      status:result.status,
      viewports:result.viewports.map(v => ({
        width:v.width, height:v.height, status:v.status, screenshot:basename(v.screenshotPath),
        overflowX:v.metrics.overflowX, visibleButtonCount:v.metrics.visibleButtonCount,
        occludedCount:v.metrics.occludedButtons.length, interactiveResult:v.interactiveResult,
      })),
      screenshots:result.screenshots.map(p => basename(p)),
    };
    await executor.writeFileSafe('evidence/visual.json', JSON.stringify(evidence,null,2));
  }
  return result;
}
